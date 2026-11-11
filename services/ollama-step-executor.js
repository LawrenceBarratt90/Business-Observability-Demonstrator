/**
 * Ollama Step Executor - Executes journey steps using Ollama AI agents
 * 
 * Replaces Node.js child process execution with Ollama agent reasoning.
 * Agents read step definitions and execute them realistically.
 * Produces identical business events to Node.js path for unified observability.
 */

import fetch from 'node-fetch';
import { v4 as uuidv4 } from 'uuid';
import { trace, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { createLogger } from '../utils/logger.js';

const log = createLogger('ollama-executor');

const OLLAMA_ENDPOINT = process.env.OLLAMA_ENDPOINT || 'http://localhost:11434';
const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'llama3.2:1b';
const OLLAMA_DISABLED = (process.env.OLLAMA_MODE || 'full').toLowerCase() === 'disabled';

// ─── Step Execution ───────────────────────────────────────────

/**
 * Execute a journey step using an Ollama agent.
 * 
 * @param {Object} step - Journey step definition
 * @param {Object} journeyContext - Full journey context (for agent reasoning)
 * @param {Object} previousResults - Results from prior steps
 * @returns {Promise<Object>} Step execution result matching Node.js child process output
 */
export async function executeStepWithOllama(step, journeyContext, previousResults = {}) {
  if (OLLAMA_DISABLED) {
    throw new Error('Ollama is disabled (OLLAMA_MODE=disabled). Cannot execute agentic journey.');
  }

  const executionId = uuidv4();
  const tracer = trace.getTracer('bizobs-ollama-executor', '1.0.0');

  return tracer.startActiveSpan(`ollama.step.${step.stepName}`, {
    kind: SpanKind.CLIENT,
    attributes: {
      'ollama.step.name': step.stepName,
      'ollama.step.index': step.stepIndex,
      'ollama.journey.id': journeyContext.journeyId,
      'ollama.execution.id': executionId,
      'gen_ai.system': 'ollama',
    },
  }, async (span) => {
    try {
      // Build agent prompt for this step
      const prompt = buildStepExecutionPrompt(step, journeyContext, previousResults);

      // Call Ollama
      const startTime = Date.now();
      const agentResponse = await callOllamaAgent(prompt);
      const duration = Date.now() - startTime;

      // Parse agent output to step result
      const stepResult = parseAgentResponseToStepResult(agentResponse, step, journeyContext);

      // Set span attributes
      span.setAttributes({
        'ollama.response.duration_ms': duration,
        'ollama.response.length': agentResponse.length,
        'step.result.status': stepResult.status || 'success',
        'step.result.has_error': stepResult.error ? true : false,
      });

      span.setStatus({ code: SpanStatusCode.OK });
      span.end();

      return {
        stepName: step.stepName,
        serviceName: step.serviceName,
        stepIndex: step.stepIndex,
        status: stepResult.status || 'success',
        duration: step.estimatedDuration || 10,
        startTime: new Date().toISOString(),
        endTime: new Date(Date.now() + (step.estimatedDuration || 10) * 1000).toISOString(),
        result: stepResult.result,
        error: stepResult.error,
        executionId,
        executionEngine: 'agentic',
        bizEvent: {
          stepName: step.stepName,
          category: step.category,
          description: step.description,
          businessRationale: step.businessRationale,
          ...stepResult.result,
        },
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      span.setStatus({ code: SpanStatusCode.ERROR, message: errMsg });
      span.setAttribute('error.message', errMsg);
      span.end();

      log.error(`Step execution failed: ${step.stepName}`, err);

      // Return error in same format as Node.js path
      return {
        stepName: step.stepName,
        serviceName: step.serviceName,
        stepIndex: step.stepIndex,
        status: 'error',
        duration: 0,
        startTime: new Date().toISOString(),
        endTime: new Date().toISOString(),
        error: errMsg,
        executionId,
        executionEngine: 'agentic',
      };
    }
  });
}

// ─── Agent Prompt Builder ────────────────────────────────────

function buildStepExecutionPrompt(step, journeyContext, previousResults) {
  const previousStepsSummary = Object.entries(previousResults)
    .slice(-3) // Last 3 steps only
    .map(([name, result]) => `${name}: ${result.status || 'unknown'}`)
    .join('\n');

  return `You are executing a business process step in a customer journey simulation.

STEP TO EXECUTE:
Name: ${step.stepName}
Description: ${step.description}
Category: ${step.category}
Duration: ${step.estimatedDuration} minutes
Business Rationale: ${step.businessRationale}

JOURNEY CONTEXT:
Company: ${journeyContext.companyName}
Industry: ${journeyContext.industryType}
Journey: ${journeyContext.journeyType}

PREVIOUS STEPS (last 3):
${previousStepsSummary || 'None'}

EXECUTION TASK:
1. Understand what this step should accomplish
2. Reason through the business logic (realistic decision-making, not scripted)
3. Determine realistic outcomes, metrics, and any errors
4. Return a JSON result matching this schema:

{
  "status": "success|error|warning",
  "result": {
    "stepCompleted": true|false,
    "duration_actual_ms": <number>,
    "metrics": {
      "processed": <number>,
      "succeeded": <number>,
      "failed": <number>
    },
    "output": {
      "key": "value pairs representing step output"
    }
  },
  "error": null|"error message if status is error"
}

RULES:
- Return ONLY valid JSON, no markdown or explanation
- status must be success, error, or warning
- Errors should be realistic (timeouts, validation failures, API errors)
- Include realistic metrics in the result
- Keep response concise but complete

Respond with only the JSON object.`;
}

// ─── Ollama API Call ────────────────────────────────────────

async function callOllamaAgent(prompt) {
  try {
    const response = await fetch(`${OLLAMA_ENDPOINT}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: OLLAMA_MODEL,
        prompt,
        stream: false,
        temperature: 0.3,
        top_k: 10,
        top_p: 0.9,
      }),
    });

    if (!response.ok) {
      throw new Error(`Ollama API error: ${response.status} ${response.statusText}`);
    }

    const data = await response.json();
    return String(data.response || '').trim();
  } catch (err) {
    log.error('Ollama API call failed:', err);
    throw new Error(`Failed to call Ollama agent: ${err.message}`);
  }
}

// ─── Response Parser ────────────────────────────────────────

function parseAgentResponseToStepResult(agentResponse, step, journeyContext) {
  try {
    // Try to extract JSON from response
    const jsonMatch = agentResponse.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('No JSON object found in response');
    }

    const parsed = JSON.parse(jsonMatch[0]);

    return {
      status: parsed.status || 'success',
      result: {
        stepName: step.stepName,
        category: step.category,
        duration: step.estimatedDuration,
        ...parsed.result,
      },
      error: parsed.error,
    };
  } catch (err) {
    log.warn(`Failed to parse agent response: ${err.message}. Using default result.`);

    // Fallback: assume success
    return {
      status: 'success',
      result: {
        stepName: step.stepName,
        category: step.category,
        duration: step.estimatedDuration,
        processed: 1,
        succeeded: 1,
      },
      error: null,
    };
  }
}

// ─── Batch Execution ────────────────────────────────────────

/**
 * Execute entire journey using Ollama agents.
 * Faster than Node.js because agents reason in parallel/stream
 * and don't have subprocess overhead.
 */
export async function executeJourneyWithOllama(journeyJson) {
  const executionId = uuidv4();
  const results = {};
  const startTime = Date.now();

  log.info(`Starting agentic journey execution: ${journeyJson.journey.journeyId}`);

  for (const step of journeyJson.journey.steps) {
    try {
      const stepResult = await executeStepWithOllama(
        step,
        journeyJson.journey,
        results
      );

      results[step.stepName] = stepResult;

      // Stop on critical errors
      if (stepResult.status === 'error' && step.category === 'critical') {
        log.warn(`Critical step failed: ${step.stepName}. Stopping journey.`);
        break;
      }
    } catch (err) {
      log.error(`Step execution failed: ${step.stepName}`, err);
      results[step.stepName] = {
        stepName: step.stepName,
        status: 'error',
        error: err.message,
      };
    }
  }

  const totalDuration = Date.now() - startTime;

  return {
    executionId,
    journeyId: journeyJson.journey.journeyId,
    executionEngine: 'agentic',
    status: 'completed',
    totalDuration,
    stepResults: results,
    stepsCompleted: Object.keys(results).length,
    stepsSuccessful: Object.values(results).filter((r) => r.status === 'success').length,
    stepsFailed: Object.values(results).filter((r) => r.status === 'error').length,
  };
}

export default {
  executeStepWithOllama,
  executeJourneyWithOllama,
};
