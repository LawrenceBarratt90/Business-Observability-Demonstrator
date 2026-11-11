import React, { useState, useEffect } from 'react';
import { Page } from '@dynatrace/strato-components-preview/layouts';
import { Flex } from '@dynatrace/strato-components/layouts';
import { Heading, Paragraph, Strong } from '@dynatrace/strato-components/typography';
import { Button } from '@dynatrace/strato-components/buttons';
import { TitleBar } from '@dynatrace/strato-components-preview/layouts';
import { SelectV2 } from '@dynatrace/strato-components-preview/forms';
import Colors from '@dynatrace/strato-design-tokens/colors';
import { InfoButton } from '../components/InfoButton';

const API_BASE = 'http://YOUR_SERVER_IP:8080/api';

interface Service {
  company: string;
  service: string;
  status: string;
}

interface ChaosConfig {
  service?: string;
  errorRate?: number;
  latency?: { enabled: boolean; min: number; max: number };
  timeout?: { enabled: boolean; duration: number };
}

const BUSINESS_GOALS = [
  { id: 'approval_mismatch', label: 'Approval Mismatch', impact: 'compliance_risk', journey: 'bmw_finance', target: 'ApprovalDecision' },
  { id: 'inventory_mismatch', label: 'Inventory Mismatch', impact: 'conversion_drop', journey: 'smyths_click_collect', target: 'ProductAvailabilityCheck' },
  { id: 'zero_order_total', label: 'Zero Order Total', impact: 'revenue_loss', journey: 'smyths_click_collect', target: 'CheckoutAndPayment' },
  { id: 'invalid_discount', label: 'Invalid Discount', impact: 'margin_erosion', journey: 'smyths_click_collect', target: 'PromotionValidation' },
];

const JOURNEYS = [
  { id: 'bmw_finance', label: '🏦 BMW Finance Application', scenarios: ['approval_mismatch'] },
  { id: 'smyths_click_collect', label: '🛍️ Smyths Click & Collect', scenarios: ['inventory_mismatch', 'zero_order_total', 'invalid_discount'] },
];

export const ChaosControl = () => {
  const [services, setServices] = useState<Service[]>([]);
  const [selectedService, setSelectedService] = useState('all');
  const [errorRate, setErrorRate] = useState(50);
  const [chaosActive, setChaosActive] = useState(false);
  const [globalErrorRate, setGlobalErrorRate] = useState(0);
  const [activeFaults, setActiveFaults] = useState<any[]>([]);
  
  // Business goal chaos state
  const [selectedJourney, setSelectedJourney] = useState('bmw_finance');
  const [selectedGoal, setSelectedGoal] = useState('approval_mismatch');
  const [businessChaosRunning, setBusinessChaosRunning] = useState(false);
  const [lastBusinessChaosResult, setLastBusinessChaosResult] = useState<any>(null);

  useEffect(() => {
    loadServices();
    loadChaosStatus();
    const interval = setInterval(() => {
      loadServices();
      loadChaosStatus();
    }, 5000);
    return () => clearInterval(interval);
  }, []);

  const loadServices = async () => {
    try {
      const response = await fetch(`${API_BASE}/admin/services/status`);
      const data = await response.json();
      setServices(data.services?.filter((s: Service) => s.status === 'running') || []);
    } catch (error) {
      console.error('Failed to load services:', error);
    }
  };

  const loadChaosStatus = async () => {
    try {
      const response = await fetch(`${API_BASE}/gremlin/status`);
      const data = await response.json();
      setGlobalErrorRate(data.globalErrorRate || 0);
      setActiveFaults(data.activeFaults || []);
      setChaosActive((data.activeFaults?.length || 0) > 0);
    } catch (error) {
      console.error('Failed to load chaos status:', error);
    }
  };

  const injectChaos = async () => {
    try {
      const config: ChaosConfig = {
        errorRate: errorRate
      };
      
      if (selectedService !== 'all') {
        config.service = selectedService;
      }

      const response = await fetch(`${API_BASE}/gremlin/inject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(config)
      });

      if (response.ok) {
        await loadChaosStatus();
      }
    } catch (error) {
      console.error('Failed to inject chaos:', error);
    }
  };

  const revertChaos = async (service?: string) => {
    try {
      const endpoint = service ? `${API_BASE}/gremlin/revert/${service}` : `${API_BASE}/gremlin/revert-all`;
      await fetch(endpoint, { method: 'POST' });
      await loadChaosStatus();
    } catch (error) {
      console.error('Failed to revert chaos:', error);
    }
  };

  const runBusinessGoalChaos = async () => {
    const goal = BUSINESS_GOALS.find(g => g.id === selectedGoal);
    if (!goal) return;

    setBusinessChaosRunning(true);
    try {
      // First: revert any existing chaos
      await fetch(`${API_BASE}/gremlin/revert-all`, { method: 'POST' });
      
      // Second: inject the semantic chaos
      const response = await fetch(`${API_BASE}/gremlin/inject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'enable_errors',
          target: goal.target,
          intensity: 9,
          duration: 180,
        })
      });

      if (response.ok) {
        // Third: run a quick journey simulation to capture the result
        const journeyPayload = goal.journey === 'bmw_finance'
          ? {
              journey: { companyName: 'BMW', domain: 'https://finance.bmw.com', industryType: 'Financial Services', journeyType: 'Finance Application', steps: [{ stepName: 'ApprovalDecision', serviceName: 'ApprovalDecisionService', category: 'Decisioning' }] },
              chained: false
            }
          : {
              journey: { companyName: 'Smyths Toys', domain: 'https://www.smythstoys.com', industryType: 'Retail', journeyType: 'Click and Collect', steps: [{ stepName: goal.target, serviceName: `${goal.target}Service`, category: 'Test' }] },
              chained: false
            };

        const journeyRes = await fetch(`${API_BASE}/journey-simulation/simulate-journey`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(journeyPayload)
        });

        if (journeyRes.ok) {
          const result = await journeyRes.json();
          setLastBusinessChaosResult({
            goal: selectedGoal,
            impact: goal.impact,
            status: 'active',
            errorType: result?.data?.journey?.steps?.[0]?.errorType || goal.id,
            httpStatus: result?.data?.journey?.steps?.[0]?.httpStatus || 'N/A',
            timestamp: new Date().toLocaleTimeString(),
          });
        }
      }
    } catch (error) {
      console.error('Failed to run business goal chaos:', error);
    } finally {
      setBusinessChaosRunning(false);
    }
  };

  return (
    <Page>
      <Page.Header>
        <TitleBar>
          <TitleBar.Title>
            <Flex alignItems="center" gap={8}>
              👹 Chaos Control - Nemesis Agent
              <InfoButton
                title="👹 Chaos Control"
                description="Inject controlled faults into running services to test resilience and trigger Dynatrace problem detection."
                sections={[
                  { label: '🎯 Target Service', detail: 'Pick a specific service or apply chaos globally to all services' },
                  { label: '💥 Error Rate slider', detail: 'Set the percentage of requests that will fail (10%-100%)' },
                  { label: '👹 Inject Chaos', detail: 'Apply the selected fault — sends a CUSTOM_DEPLOYMENT event to Dynatrace' },
                  { label: '💤 💥 📊 Quick Recipes', detail: 'Pre-built fault combos: Network Flakiness, Service Outage, Load Testing' },
                  { label: '⏹️ Revert All Chaos', detail: 'Remove all active faults and return services to normal' },
                  { label: 'Active Faults', detail: 'Shows currently injected faults with per-fault revert buttons' },
                ]}
                footer="Chaos events are tagged [ROOT CAUSE] so Dynatrace Intelligence correlates them with problems."
                color="#ff5252"
              />
            </Flex>
          </TitleBar.Title>
          <TitleBar.Subtitle>Inject controlled chaos into your services for testing resilience</TitleBar.Subtitle>
        </TitleBar>
      </Page.Header>

      <Page.Main>
        <div style={{ padding: 24 }}>
          {/* Status Banner */}
          <div style={{ 
            padding: 20,
            marginBottom: 24,
            background: chaosActive ? 'rgba(255, 82, 82, 0.2)' : 'rgba(115, 190, 40, 0.2)',
            borderRadius: 8,
            border: `2px solid ${chaosActive ? '#ff5252' : Colors.Charts.Categorical.Color02.Default}`
          }}>
            <Flex justifyContent="space-between" alignItems="center">
              <div>
                <Heading level={2} style={{ marginBottom: 8 }}>
                  {chaosActive ? '⚠️ Chaos Active' : '✅ System Healthy'}
                </Heading>
                <Paragraph>
                  Global Error Rate: <Strong style={{ fontSize: 24 }}>
                    {(globalErrorRate * 100).toFixed(1)}%
                  </Strong>
                </Paragraph>
                <Paragraph style={{ fontSize: 12, opacity: 0.7 }}>
                  {chaosActive ? `${activeFaults.length} active fault(s) injected` : 'No chaos currently active'}
                </Paragraph>
              </div>
              {chaosActive && (
                <Button color="critical" onClick={() => revertChaos()}>
                  ⏹️ Revert All Chaos
                </Button>
              )}
            </Flex>
          </div>

          {/* Business Goal Chaos Section */}
          <div style={{
            padding: 24,
            marginBottom: 24,
            background: 'linear-gradient(135deg, rgba(230, 126, 34, 0.1) 0%, rgba(230, 126, 34, 0.05) 100%)',
            borderRadius: 8,
            border: '2px solid #e67e22'
          }}>
            <Heading level={3} style={{ marginBottom: 16, color: '#e67e22' }}>
              🎯 Break a Business Goal
            </Heading>
            <Paragraph style={{ marginBottom: 20, fontSize: 14, opacity: 0.9 }}>
              Pick a journey, pick what to break, hit go. Watch Dynatrace light up.
            </Paragraph>

            <Flex gap={16} style={{ marginBottom: 16 }} alignItems="flex-end">
              <div style={{ flex: 1 }}>
                <Paragraph style={{ marginBottom: 8, fontWeight: 600 }}>Journey</Paragraph>
                <SelectV2 value={selectedJourney} onChange={(v) => {
                  setSelectedJourney(v as string);
                  const journey = JOURNEYS.find(j => j.id === v);
                  if (journey && journey.scenarios.length > 0) {
                    setSelectedGoal(journey.scenarios[0]);
                  }
                }}>
                  {JOURNEYS.map(j => (
                    <SelectV2.Option key={j.id} value={j.id}>{j.label}</SelectV2.Option>
                  ))}
                </SelectV2>
              </div>

              <div style={{ flex: 1 }}>
                <Paragraph style={{ marginBottom: 8, fontWeight: 600 }}>Break This</Paragraph>
                <SelectV2 value={selectedGoal} onChange={(v) => setSelectedGoal(v as string)}>
                  {BUSINESS_GOALS
                    .filter(g => {
                      const journey = JOURNEYS.find(j => j.id === selectedJourney);
                      return journey?.scenarios.includes(g.id);
                    })
                    .map(g => (
                      <SelectV2.Option key={g.id} value={g.id}>{g.label}</SelectV2.Option>
                    ))}
                </SelectV2>
              </div>

              <Button
                color="critical"
                onClick={runBusinessGoalChaos}
                disabled={businessChaosRunning}
                style={{ padding: '12px 32px', fontWeight: 'bold', fontSize: 16 }}
              >
                {businessChaosRunning ? '⏳ Running...' : '🚀 Go'}
              </Button>
            </Flex>

            {lastBusinessChaosResult && (
              <div style={{
                padding: 16,
                background: 'rgba(255, 82, 82, 0.15)',
                borderRadius: 6,
                border: '1px solid rgba(255, 82, 82, 0.3)',
                marginTop: 12
              }}>
                <Flex justifyContent="space-between" alignItems="center">
                  <div>
                    <Paragraph style={{ marginBottom: 8 }}>
                      <Strong>💥 {BUSINESS_GOALS.find(g => g.id === lastBusinessChaosResult.goal)?.label} is breaking</Strong>
                    </Paragraph>
                    <Paragraph style={{ fontSize: 12, opacity: 0.8 }}>
                      Error Type: <Strong>{lastBusinessChaosResult.errorType}</Strong> · 
                      HTTP Status: <Strong>{lastBusinessChaosResult.httpStatus}</Strong> · 
                      Impact: <Strong>{BUSINESS_GOALS.find(g => g.id === lastBusinessChaosResult.goal)?.impact}</Strong>
                    </Paragraph>
                    <Paragraph style={{ fontSize: 11, opacity: 0.6, marginTop: 4 }}>
                      {lastBusinessChaosResult.timestamp}
                    </Paragraph>
                  </div>
                  <Button 
                    variant="default" 
                    onClick={() => revertChaos()}
                    style={{ padding: '8px 16px' }}
                  >
                    ✋ Stop
                  </Button>
                </Flex>
              </div>
            )}
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 24 }}>
            {/* Left Column: Chaos Injection */}
            <div style={{ 
              padding: 24,
                background: Colors.Background.Surface.Default,
              borderRadius: 8,
              border: `2px solid #ff5252`
            }}>
              <Heading level={3} style={{ marginBottom: 20, color: '#ff5252' }}>
                👹 Inject Chaos
              </Heading>

              <Flex flexDirection="column" gap={20}>
                <div>
                  <Paragraph style={{ marginBottom: 8, fontWeight: 600 }}>
                    🎯 Target Service
                  </Paragraph>
                  <SelectV2
                    value={selectedService}
                    onChange={(value) => setSelectedService(value as string)}
                  >
                    <SelectV2.Option value="all">All Services (Global)</SelectV2.Option>
                    {services.map((service) => (
                      <SelectV2.Option key={`${service.company}-${service.service}`} value={service.service}>
                        {service.service} ({service.company})
                      </SelectV2.Option>
                    ))}
                  </SelectV2>
                </div>

                <div>
                  <Paragraph style={{ marginBottom: 8, fontWeight: 600 }}>
                    💥 Error Rate: {errorRate}%
                  </Paragraph>
                  <input
                    type="range"
                    min="10"
                    max="100"
                    step="10"
                    value={errorRate}
                    onChange={(e) => setErrorRate(parseInt(e.target.value))}
                    style={{
                      width: '100%',
                      height: 8,
                      borderRadius: 4,
                      background: `linear-gradient(to right, ${Colors.Charts.Categorical.Color02.Default} 0%, #ff5252 ${errorRate}%, ${Colors.Background.Base.Default} ${errorRate}%)`,
                      outline: 'none',
                      cursor: 'pointer'
                    }}
                  />
                  <Flex justifyContent="space-between" style={{ marginTop: 4, fontSize: 11, opacity: 0.7 }}>
                    <span>Low (10%)</span>
                    <span>Medium (50%)</span>
                    <span>High (100%)</span>
                  </Flex>
                </div>

                <Paragraph style={{ fontSize: 12, padding: 12, background: 'rgba(255, 82, 82, 0.1)', borderRadius: 4 }}>
                  ⚠️ <Strong>Warning:</Strong> This will cause {errorRate}% of requests to {selectedService === 'all' ? 'all services' : selectedService} to fail with errors.
                </Paragraph>

                <Button 
                  color="critical"
                  onClick={injectChaos}
                  style={{ padding: '16px 24px', fontSize: 16, fontWeight: 'bold' }}
                >
                  👹 Inject Chaos
                </Button>

                <div style={{ 
                  marginTop: 20,
                  paddingTop: 20,
                  borderTop: `1px solid ${Colors.Border.Neutral.Default}`
                }}>
                  <Heading level={4} style={{ marginBottom: 12 }}>🧠 Quick Recipes</Heading>
                  <Flex flexDirection="column" gap={8}>
                    <Button 
                      variant="default"
                      onClick={() => { setSelectedService('all'); setErrorRate(20); }}
                      style={{ justifyContent: 'flex-start', padding: '8px 12px' }}
                    >
                      💤 Network Flakiness (20% global)
                    </Button>
                    <Button 
                      variant="default"
                      onClick={() => { setErrorRate(80); }}
                      style={{ justifyContent: 'flex-start', padding: '8px 12px' }}
                    >
                      💥 Service Outage (80% errors)
                    </Button>
                    <Button 
                      variant="default"
                      onClick={() => { setErrorRate(50); }}
                      style={{ justifyContent: 'flex-start', padding: '8px 12px' }}
                    >
                      📊 Load Testing Scenario (50%)
                    </Button>
                  </Flex>
                </div>
              </Flex>
            </div>

            {/* Right Column: Active Faults */}
            <div style={{ 
              padding: 24,
              background: Colors.Background.Surface.Default,
              borderRadius: 8
            }}>
              <Flex justifyContent="space-between" alignItems="center" style={{ marginBottom: 20 }}>
                <Heading level={3}>⚡ Active Faults</Heading>
                <Button variant="default" onClick={loadChaosStatus}>
                  🔄 Refresh
                </Button>
              </Flex>

              {activeFaults.length === 0 ? (
                <div style={{ 
                  padding: 40,
                  textAlign: 'center',
                  background: 'rgba(115, 190, 40, 0.1)',
                  borderRadius: 8
                }}>
                  <Paragraph style={{ fontSize: 40, marginBottom: 16 }}>✅</Paragraph>
                  <Heading level={4} style={{ marginBottom: 8 }}>No Active Faults</Heading>
                  <Paragraph style={{ fontSize: 14, opacity: 0.7 }}>
                    All services are running normally
                  </Paragraph>
                </div>
              ) : (
                <Flex flexDirection="column" gap={12}>
                  {activeFaults.map((fault, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: 16,
                        background: 'rgba(255, 82, 82, 0.1)',
                        borderRadius: 8,
                        border: '1px solid rgba(255, 82, 82, 0.3)'
                      }}
                    >
                      <Flex justifyContent="space-between" alignItems="flex-start">
                        <div style={{ flex: 1 }}>
                          <Heading level={4} style={{ marginBottom: 4, color: '#ff5252' }}>
                            {fault.service || 'Global'}
                          </Heading>
                          <Paragraph style={{ fontSize: 12, marginBottom: 8 }}>
                            Error Rate: <Strong>{(fault.errorRate * 100).toFixed(0)}%</Strong>
                          </Paragraph>
                          {fault.since && (
                            <Paragraph style={{ fontSize: 11, opacity: 0.6 }}>
                              Active since: {new Date(fault.since).toLocaleTimeString()}
                            </Paragraph>
                          )}
                        </div>
                        <Button 
                          variant="default"
                          onClick={() => revertChaos(fault.service)}
                          style={{ padding: '4px 8px' }}
                        >
                          ⏹️ Revert
                        </Button>
                      </Flex>
                    </div>
                  ))}
                </Flex>
              )}

              {/* Info Section */}
              <div style={{ 
                marginTop: 24,
                padding: 16,
                background: 'rgba(0, 161, 201, 0.1)',
                borderRadius: 8
              }}>
                <Heading level={4} style={{ marginBottom: 8 }}>ℹ️ About Chaos Engineering</Heading>
                <Paragraph style={{ fontSize: 12, lineHeight: 1.6 }}>
                  Chaos engineering tests system resilience by intentionally injecting faults. 
                  Monitor your Dynatrace dashboard to see how the system responds to failures 
                  and verify your error handling and recovery mechanisms.
                </Paragraph>
              </div>
            </div>
          </div>
        </div>
      </Page.Main>
    </Page>
  );
};
