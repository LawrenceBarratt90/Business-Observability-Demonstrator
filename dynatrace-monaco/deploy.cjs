#!/usr/bin/env node
/**
 * Automated Dynatrace Configuration Deployment
 * Deploys all required settings for BizObs Application via Dynatrace Settings API
 */

const https = require('https');
const fs = require('fs');
const path = require('path');

// Configuration
const DT_ENVIRONMENT = process.env.DT_ENVIRONMENT || process.env.DYNATRACE_URL;
const DT_API_TOKEN = process.env.DT_API_TOKEN || process.env.DYNATRACE_TOKEN;
const DT_CONFIG_OAUTH_CLIENT_ID = process.env.DT_CONFIG_OAUTH_CLIENT_ID;
const DT_CONFIG_OAUTH_CLIENT_SECRET = process.env.DT_CONFIG_OAUTH_CLIENT_SECRET;
const DT_CONFIG_OAUTH_RESOURCE = process.env.DT_CONFIG_OAUTH_RESOURCE;
const DT_CONFIG_OAUTH_SCOPE = process.env.DT_CONFIG_OAUTH_SCOPE || '';
const DT_CONFIG_OAUTH_TOKEN_URL = process.env.DT_CONFIG_OAUTH_TOKEN_URL;

if (!DT_ENVIRONMENT || (!DT_API_TOKEN && !(DT_CONFIG_OAUTH_CLIENT_ID && DT_CONFIG_OAUTH_CLIENT_SECRET))) {
    console.error('❌ Error: Required environment variables not set');
    console.error('   DT_ENVIRONMENT or DYNATRACE_URL: Your Dynatrace tenant URL');
    console.error('   Either:');
    console.error('   • DT_API_TOKEN or DYNATRACE_TOKEN (Api-Token with settings/openpipeline scopes)');
    console.error('   • DT_CONFIG_OAUTH_CLIENT_ID + DT_CONFIG_OAUTH_CLIENT_SECRET (OAuth client credentials)');
    process.exit(1);
}

const DT_URL = DT_ENVIRONMENT.replace(/\/$/, '');
const CONFIG_DIR = path.join(__dirname, 'projects', 'bizobs-app');

console.log('🚀 BizObs Dynatrace Configuration Deployment');
console.log('==============================================');
console.log(`🌐 Environment: ${DT_URL}`);
if (DT_API_TOKEN) {
    console.log(`🔑 Auth: Api-Token ${DT_API_TOKEN.substring(0, 15)}...`);
} else {
    console.log(`🔑 Auth: OAuth client ${String(DT_CONFIG_OAUTH_CLIENT_ID).substring(0, 15)}...`);
}
console.log('');

function deriveOauthTokenUrl() {
    if (DT_CONFIG_OAUTH_TOKEN_URL) return DT_CONFIG_OAUTH_TOKEN_URL;
    const host = DT_URL.replace(/^https?:\/\//, '');
    if (host.includes('.sprint.') || host.includes('.dev.')) {
        return 'https://sso-sprint.dynatracelabs.com/sso/oauth2/token';
    }
    if (host.includes('dynatracelabs.com')) {
        return 'https://sso.dynatracelabs.com/sso/oauth2/token';
    }
    return 'https://sso.dynatrace.com/sso/oauth2/token';
}

async function getOAuthAccessToken() {
    return new Promise((resolve, reject) => {
        const tokenUrl = deriveOauthTokenUrl();
        const url = new URL(tokenUrl);
        const body = new URLSearchParams({
            grant_type: 'client_credentials',
        });
        if (DT_CONFIG_OAUTH_SCOPE) {
            body.set('scope', DT_CONFIG_OAUTH_SCOPE);
        }
        if (DT_CONFIG_OAUTH_RESOURCE) {
            body.set('resource', DT_CONFIG_OAUTH_RESOURCE);
        }

        const credentials = Buffer.from(`${DT_CONFIG_OAUTH_CLIENT_ID}:${DT_CONFIG_OAUTH_CLIENT_SECRET}`).toString('base64');
        const req = https.request(url, {
            method: 'POST',
            headers: {
                'Authorization': `Basic ${credentials}`,
                'Content-Type': 'application/x-www-form-urlencoded',
            },
        }, (res) => {
            let responseBody = '';
            res.on('data', chunk => responseBody += chunk);
            res.on('end', () => {
                let parsed;
                try {
                    parsed = responseBody ? JSON.parse(responseBody) : {};
                } catch {
                    parsed = { raw: responseBody };
                }

                if (res.statusCode >= 200 && res.statusCode < 300 && parsed.access_token) {
                    resolve(parsed.access_token);
                } else {
                    reject(new Error(`OAuth token request failed (${res.statusCode}): ${JSON.stringify(parsed)}`));
                }
            });
        });

        req.on('error', reject);
        req.write(body.toString());
        req.end();
    });
}

/**
 * Make API request to Dynatrace
 */
function apiRequest(method, endpoint, data = null, authHeader = '') {
    return new Promise((resolve, reject) => {
        const url = new URL(endpoint, DT_URL);
        const options = {
            method: method,
            headers: {
                'Authorization': authHeader,
                'Content-Type': 'application/json'
            }
        };

        const req = https.request(url, options, (res) => {
            let body = '';
            res.on('data', chunk => body += chunk);
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    resolve({ statusCode: res.statusCode, body: body ? JSON.parse(body) : null });
                } else {
                    reject({ statusCode: res.statusCode, body: body, message: `API Error: ${res.statusCode}` });
                }
            });
        });

        req.on('error', reject);
        if (data) req.write(JSON.stringify(data));
        req.end();
    });
}

/**
 * Deploy a settings object
 */
async function deploySettings(schemaId, scopeType, scope, value, authHeader) {
    const payload = {
        schemaId: schemaId,
        scope: scope,
        value: value
    };

    try {
        const response = await apiRequest('POST', '/api/v2/settings/objects', [payload], authHeader);
        return response;
    } catch (error) {
        throw error;
    }
}

/**
 * Main deployment function
 */
async function deploy() {
    const results = [];
    let authHeader = '';

    if (DT_API_TOKEN) {
        authHeader = `Api-Token ${DT_API_TOKEN}`;
    } else {
        const accessToken = await getOAuthAccessToken();
        authHeader = `Bearer ${accessToken}`;
    }

    // 0. Enable OneAgent Features (Node.js Business Events)
    console.log('0️⃣  Enabling OneAgent Features (Node.js Business Events)...');
    try {
        const oneAgentFeatures = {
            enabled: true,
            featureSets: ['nodejs_business_events']
        };
        await deploySettings('builtin:oneagent.features', 'environment', 'environment', oneAgentFeatures, authHeader);
        console.log('   ✅ OneAgent features enabled');
        results.push({ name: 'OneAgent features', ok: true });
    } catch (error) {
        console.error(`   ⚠️  Could not auto-enable: ${error.message || error.body || error}`);
        console.error('      → Enable manually: Settings > OneAgent Features > Node.js Business Events');
        results.push({ name: 'OneAgent features', ok: false });
    }

    // 1. Business Event Capture Rule
    console.log('\n1️⃣  Deploying Business Event Capture Rule...');
    try {
        const captureRule = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'capture-rule.json'), 'utf8'));
        await deploySettings('builtin:bizevents-processing-rules.rule', 'environment', 'environment', captureRule, authHeader);
        console.log('   ✅ Capture rule deployed');
        results.push({ name: 'Business Event Capture Rule', ok: true });
    } catch (error) {
        console.error(`   ❌ Failed: ${error.message || error.body || error}`);
        console.error('      → You may need to configure this manually in Settings > Business Analytics > OneAgent');
        results.push({ name: 'Business Event Capture Rule', ok: false });
    }

    // 2. Service Naming Rule
    console.log('\n2️⃣  Deploying Service Naming Rule...');
    try {
        const serviceNaming = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'service-naming.json'), 'utf8'));
        await deploySettings('builtin:service-naming', 'environment', 'environment', serviceNaming, authHeader);
        console.log('   ✅ Service naming rule deployed');
        results.push({ name: 'Service Naming Rule', ok: true });
    } catch (error) {
        console.error(`   ❌ Failed: ${error.message || error.body || error}`);
        console.error('      → You may need to configure this manually in Settings > Service naming rules');
        results.push({ name: 'Service Naming Rule', ok: false });
    }

    // 3. OpenPipeline Pipeline
    console.log('\n3️⃣  Deploying OpenPipeline Pipeline (with primary-tags enrichment)...');
    try {
        const pipeline = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'openpipeline-pipeline.json'), 'utf8'));
        await deploySettings('builtin:openpipeline.events.pipelines', 'environment', 'environment', pipeline, authHeader);
        console.log('   ✅ Pipeline deployed');
        results.push({ name: 'OpenPipeline Pipeline', ok: true });
    } catch (error) {
        console.error(`   ❌ Failed: ${error.message || error.body || error}`);
        console.error('      → You may need to configure this manually in OpenPipeline > Business events > Pipelines');
        results.push({ name: 'OpenPipeline Pipeline', ok: false });
    }

    // 4. Dynamic Routing
    console.log('\n4️⃣  Deploying Dynamic Routing...');
    try {
        const routing = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'openpipeline-routing.json'), 'utf8'));
        await deploySettings('builtin:openpipeline.events.routing', 'environment', 'environment', routing, authHeader);
        console.log('   ✅ Dynamic routing deployed');
        results.push({ name: 'OpenPipeline Dynamic Routing', ok: true });
    } catch (error) {
        console.error(`   ❌ Failed: ${error.message || error.body || error}`);
        console.error('      → You may need to configure this manually in OpenPipeline > Dynamic routing');
        results.push({ name: 'OpenPipeline Dynamic Routing', ok: false });
    }

    console.log('\n==============================================');
    const failed = results.filter(r => !r.ok);
    const succeeded = results.filter(r => r.ok);
    if (failed.length === 0) {
        console.log('🎉 Deployment Complete!');
    } else {
        console.log('⚠️  Deployment completed with failures');
    }
    console.log('==============================================');
    console.log('\n✅ Configuration Deployed:');
    succeeded.forEach((item) => console.log(`   • ${item.name}`));
    if (failed.length > 0) {
        console.log('\n❌ Failed to deploy:');
        failed.forEach((item) => console.log(`   • ${item.name}`));
    }
    console.log('\n📋 Next Steps:');
    console.log('1. Restart your Node.js application (if running)');
    console.log('2. Run test simulations through BizObs UI');
    console.log('3. Validate with queries in Notebooks');
    console.log('\n📚 See DynatraceConfig.md for validation queries');
    console.log('');

    if (failed.length > 0) {
        process.exitCode = 2;
    }
}

// Run deployment
deploy().catch(error => {
    console.error('\n❌ Deployment failed:', error);
    process.exit(1);
});
