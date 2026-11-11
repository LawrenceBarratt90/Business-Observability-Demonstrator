import React, { useState, useEffect } from 'react';
import { Page } from '@dynatrace/strato-components-preview/layouts';
import { Flex } from '@dynatrace/strato-components/layouts';
import { Heading, Paragraph, Strong } from '@dynatrace/strato-components/typography';
import { Button } from '@dynatrace/strato-components/buttons';
import { TitleBar } from '@dynatrace/strato-components-preview/layouts';
import Colors from '@dynatrace/strato-design-tokens/colors';
import { getEnvironmentUrl } from '@dynatrace-sdk/app-environment';
import { functions } from '@dynatrace-sdk/app-utils';
import { InfoButton } from '../components/InfoButton';
import { canonicalJourneyPrimaryTag, normalizePrimaryTagValue } from '../utils/tagNormalizer';
import { loadAppSettings } from '../services/app-settings';

type ApiSettings = {
  host: string;
  port: string;
  protocol: string;
};

const DEFAULT_API_SETTINGS: ApiSettings = {
  host: 'localhost',
  port: '8080',
  protocol: 'http',
};

/** Build a URL to the Dynatrace Services Explorer filtered by latest primary_tags */
const getServicesUiUrl = (companyName: string, journeyType?: string) => {
  const tenantUrl = (() => { try { return getEnvironmentUrl().replace(/\/$/, ''); } catch { return 'https://YOUR_TENANT_ID.apps.dynatracelabs.com'; } })();
  const companyTag = normalizePrimaryTagValue(companyName);
  const journeyTag = canonicalJourneyPrimaryTag(String(journeyType || ''));
  const journeyFilter = journeyTag ? `primary_tags.journey_type = ${journeyTag}` : '';
  const filter = journeyFilter
    ? `primary_tags.company = ${companyTag} AND ${journeyFilter}`
    : `primary_tags.company = ${companyTag}`;
  return `${tenantUrl}/ui/apps/dynatrace.services/explorer/services?perspective=performance&sort=healthIndicators%3Adescending#filtering=${encodeURIComponent(filter)}`;
};

interface Service {
  company: string;
  service: string;
  status: string;
  logicalService?: boolean;
  port?: number;
  baseUrl?: string;
  pid?: number;
  startTime?: string;
  uptime?: number;
}

export const ServiceDashboard = () => {
  const [services, setServices] = useState<Service[]>([]);
  const [loading, setLoading] = useState(true);
  const [lastUpdate, setLastUpdate] = useState<Date>(new Date());
  const [selectedTab, setSelectedTab] = useState<'all' | 'running' | 'stopped'>('all');
  const [apiSettings, setApiSettings] = useState<ApiSettings>(DEFAULT_API_SETTINGS);

  useEffect(() => {
    let isMounted = true;

    const initialize = async () => {
      try {
        const loaded = await loadAppSettings();
        if (isMounted) {
          setApiSettings({
            host: loaded.settings.apiHost || DEFAULT_API_SETTINGS.host,
            port: loaded.settings.apiPort || DEFAULT_API_SETTINGS.port,
            protocol: loaded.settings.apiProtocol || DEFAULT_API_SETTINGS.protocol,
          });
        }
      } catch {
        // Keep defaults if settings cannot be loaded.
      }
    };

    initialize();

    return () => {
      isMounted = false;
    };
  }, []);

  useEffect(() => {
    loadServices();
    const interval = setInterval(() => {
      loadServices();
      setLastUpdate(new Date());
    }, 5000); // Refresh every 5 seconds
    return () => clearInterval(interval);
  }, [apiSettings.host, apiSettings.port, apiSettings.protocol]);

  const apiBaseUrl = `${apiSettings.protocol}://${apiSettings.host}:${apiSettings.port}/api`;

  const loadServices = async () => {
    try {
      const response = await functions.call('proxy-api', {
        data: {
          action: 'get-services',
          apiHost: apiSettings.host,
          apiPort: apiSettings.port,
          apiProtocol: apiSettings.protocol,
        },
      });
      const payload = await response.json() as any;
      const childServices = Array.isArray(payload?.data?.childServices) ? payload.data.childServices : [];

      const mappedServices: Service[] = childServices.map((svc: any) => ({
        company: svc.companyName || svc.companyContext?.companyName || 'unknown',
        service: svc.service || svc.serviceName || 'unknown',
        status: svc.status || (svc.running ? 'running' : 'stopped'),
        logicalService: svc.logicalService === true,
        port: svc.port,
        pid: svc.pid,
        startTime: svc.startTime,
        uptime: typeof svc.uptime === 'number' ? svc.uptime : undefined,
        baseUrl: svc.port ? `${apiSettings.protocol}://${apiSettings.host}:${svc.port}` : undefined,
      }));

      setServices(mappedServices);
      setLoading(false);
    } catch (error) {
      console.error('Failed to load services:', error);
      setLoading(false);
    }
  };

  const stopService = async (company: string, service: string) => {
    try {
      await functions.call('proxy-api', {
        data: {
          action: 'stop-service',
          apiHost: apiSettings.host,
          apiPort: apiSettings.port,
          apiProtocol: apiSettings.protocol,
          body: { companyName: company, serviceName: service },
        },
      });
      await loadServices();
    } catch (error) {
      console.error('Failed to stop service:', error);
    }
  };

  const startService = async (company: string, service: string) => {
    try {
      await functions.call('proxy-api', {
        data: {
          action: 'start-service',
          apiHost: apiSettings.host,
          apiPort: apiSettings.port,
          apiProtocol: apiSettings.protocol,
          body: { companyName: company, serviceName: service },
        },
      });
      await loadServices();
    } catch (error) {
      console.error('Failed to start service:', error);
    }
  };

  const stopAllServices = async () => {
    if (!confirm('Stop all running services?')) return;
    try {
      await functions.call('proxy-api', {
        data: {
          action: 'stop-all-services',
          apiHost: apiSettings.host,
          apiPort: apiSettings.port,
          apiProtocol: apiSettings.protocol,
        },
      });
      await loadServices();
    } catch (error) {
      console.error('Failed to stop all services:', error);
    }
  };

  const filteredServices = services.filter(s => {
    if (selectedTab === 'running') return s.status === 'running';
    if (selectedTab === 'stopped') return s.status !== 'running';
    return true;
  });

  const runningCount = services.filter(s => s.status === 'running').length;
  const stoppedCount = services.length - runningCount;

  const groupedServices = filteredServices.reduce((acc, service) => {
    if (!acc[service.company]) acc[service.company] = [];
    acc[service.company].push(service);
    return acc;
  }, {} as Record<string, Service[]>);

  return (
    <Page>
      <Page.Header>
        <TitleBar>
          <TitleBar.Title>
            <Flex alignItems="center" gap={8}>
              Service Dashboard
              <InfoButton
                title="📋 Service Dashboard"
                description="Real-time view of all generated microservices grouped by company."
                sections={[
                  { label: 'All / Running / Stopped', detail: 'Filter services by status' },
                  { label: '🔄 Refresh', detail: 'Manually refresh the service list (also auto-refreshes every 5s)' },
                  { label: '⏹️ Stop All', detail: 'Stop all running services at once' },
                  { label: 'Start / Stop', detail: 'Control individual services per company' },
                  { label: '🔗 Service links', detail: 'Click a company name to open Dynatrace Services filtered by that company' },
                ]}
                footer="Services are auto-discovered by OneAgent and appear in Dynatrace within ~2 minutes."
              />
            </Flex>
          </TitleBar.Title>
          <TitleBar.Subtitle>
            Real-time service monitoring and management · Last update: {lastUpdate.toLocaleTimeString()}
          </TitleBar.Subtitle>
        </TitleBar>
      </Page.Header>

      <Page.Main>
        <div style={{ padding: 24 }}>
          {/* Stats Bar */}
          <Flex gap={16} style={{ marginBottom: 24 }}>
            <div style={{ 
              flex: 1,
              padding: 20,
              background: Colors.Background.Surface.Default,
              borderRadius: 8,
              border: `2px solid ${Colors.Charts.Categorical.Color02.Default}`
            }}>
              <Heading level={1} style={{ color: Colors.Charts.Categorical.Color02.Default, marginBottom: 8 }}>
                {runningCount}
              </Heading>
              <Paragraph>Running Services</Paragraph>
            </div>

            <div style={{ 
              flex: 1,
              padding: 20,
              background: Colors.Background.Surface.Default,
              borderRadius: 8,
              border: `2px solid ${Colors.Border.Neutral.Default}`
            }}>
              <Heading level={1} style={{ opacity: 0.5, marginBottom: 8 }}>
                {stoppedCount}
              </Heading>
              <Paragraph>Stopped Services</Paragraph>
            </div>

            <div style={{ 
              flex: 1,
              padding: 20,
              background: Colors.Background.Surface.Default,
              borderRadius: 8,
              border: `2px solid ${Colors.Theme.Primary['70']}`
            }}>
              <Heading level={1} style={{ color: Colors.Theme.Primary['70'], marginBottom: 8 }}>
                {services.length}
              </Heading>
              <Paragraph>Total Services</Paragraph>
            </div>
          </Flex>

          {/* Action Bar */}
          <Flex gap={12} justifyContent="space-between" alignItems="center" style={{ marginBottom: 24 }}>
            <Flex gap={8}>
              <Button 
                variant={selectedTab === 'all' ? 'emphasized' : 'default'}
                onClick={() => setSelectedTab('all')}
              >
                All ({services.length})
              </Button>
              <Button 
                variant={selectedTab === 'running' ? 'emphasized' : 'default'}
                onClick={() => setSelectedTab('running')}
                style={{ color: selectedTab === 'running' ? Colors.Charts.Categorical.Color02.Default : undefined }}
              >
                🟢 Running ({runningCount})
              </Button>
              <Button 
                variant={selectedTab === 'stopped' ? 'emphasized' : 'default'}
                onClick={() => setSelectedTab('stopped')}
              >
                ⚫ Stopped ({stoppedCount})
              </Button>
            </Flex>

            <Flex gap={8}>
              <Button onClick={loadServices}>
                🔄 Refresh
              </Button>
              {runningCount > 0 && (
                <Button color="critical" onClick={stopAllServices}>
                  ⏹️ Stop All
                </Button>
              )}
            </Flex>
          </Flex>

          {/* Services List */}
          {loading ? (
            <div style={{ textAlign: 'center', padding: 40 }}>
              <Paragraph>Loading services...</Paragraph>
            </div>
          ) : filteredServices.length === 0 ? (
            <div style={{ 
              padding: 40,
              textAlign: 'center',
              background: Colors.Background.Surface.Default,
              borderRadius: 8
            }}>
              <Heading level={3} style={{ marginBottom: 16 }}>No services {selectedTab !== 'all' ? selectedTab : 'available'}</Heading>
              <Paragraph>Start services from the home page or using the API at {apiBaseUrl}</Paragraph>
            </div>
          ) : (
            <div>
              {Object.entries(groupedServices).map(([company, companyServices]) => (
                <div key={company} style={{ marginBottom: 32 }}>
                  <Heading level={3} style={{ 
                    marginBottom: 16,
                    paddingBottom: 8,
                    borderBottom: `2px solid ${Colors.Border.Neutral.Default}`
                  }}>
                    🏢 <a href={getServicesUiUrl(company)} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'none', color: 'inherit', borderBottom: '1px dashed rgba(0,161,201,0.5)' }}>{company}</a>
                  </Heading>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(350px, 1fr))', gap: 16 }}>
                    {companyServices.map((service) => (
                      <div
                        key={`${service.company}-${service.service}`}
                        style={{
                          padding: 20,
                          background: Colors.Background.Surface.Default,
                          borderRadius: 8,
                          border: `2px solid ${service.status === 'running' ? Colors.Charts.Categorical.Color02.Default : Colors.Border.Neutral.Default}`,
                          position: 'relative'
                        }}
                      >
                        <Flex justifyContent="space-between" alignItems="flex-start" style={{ marginBottom: 12 }}>
                          <div>
                            <Heading level={4} style={{ marginBottom: 4 }}>
                              {service.status === 'running' ? '🟢' : '⚫'} {service.service}
                            </Heading>
                            <Paragraph style={{ fontSize: 12, opacity: 0.7 }}>
                              Status: <Strong>
                                {service.status}
                              </Strong>
                            </Paragraph>
                          </div>
                          {service.status === 'running' ? (
                            <Button 
                            variant="default"
                              onClick={() => stopService(service.company, service.service)}
                              style={{ padding: '4px 8px' }}
                            >
                              {service.logicalService ? 'Stop Journey' : 'Stop'}
                            </Button>
                          ) : (
                            <Button 
                              variant="default"
                              onClick={() => startService(service.company, service.service)}
                              style={{ padding: '4px 8px' }}
                            >
                              {service.logicalService ? 'Start Journey' : 'Start'}
                            </Button>
                          )}
                        </Flex>

                        {service.port && (
                          <div style={{ fontSize: 12, marginTop: 8 }}>
                            <Paragraph style={{ fontSize: 12 }}>
                              Port: <Strong>{service.port}</Strong>
                            </Paragraph>
                            {service.baseUrl && (
                              <Paragraph style={{ fontSize: 12, wordBreak: 'break-all' }}>
                                URL: <a href={service.baseUrl} target="_blank" rel="noopener noreferrer" style={{ color: Colors.Theme.Primary['70'] }}>
                                  {service.baseUrl}
                                </a>
                              </Paragraph>
                            )}
                          </div>
                        )}

                        {typeof service.uptime === 'number' && service.uptime > 0 && (
                          <Paragraph style={{ fontSize: 11, marginTop: 8, opacity: 0.6 }}>
                            Uptime: {service.uptime}s
                          </Paragraph>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </Page.Main>
    </Page>
  );
};
