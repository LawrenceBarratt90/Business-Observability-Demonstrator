import React from 'react';
import { Flex } from '@dynatrace/strato-components/layouts';
import { Paragraph, Strong } from '@dynatrace/strato-components/typography';
import { Button } from '@dynatrace/strato-components/buttons';
import Colors from '@dynatrace/strato-design-tokens/colors';

export interface RunningService {
  service: string;
  running: boolean;
  status?: string;
  pid: number;
  port?: number;
  companyName?: string;
  journeyType?: string;
  baseServiceName?: string;
  releaseStage?: string;
  serviceVersion?: number;
}

interface ServicesModalProps {
  isOpen: boolean;
  onClose: () => void;
  servicesStatus: string;
  isLoadingServices: boolean;
  runningServices: RunningService[];
  getServicesUiUrl: (companyName: string, journeyType?: string) => string;
  stopCompanyServices: (company: string) => void;
  isStoppingServices: boolean;
  stoppingCompany: string | null;
  isServiceRunning: (service: Partial<RunningService>) => boolean;
  loadRunningServices: () => void;
  loadDormantServices: () => void;
  stopAllServices: () => void;
  dormantServices: any[];
  setShowDormantWarning: (value: string | null) => void;
  isClearingDormant: boolean;
  isLoadingDormant: boolean;
  clearingDormantCompany: string | null;
}

export const ServicesModal = ({
  isOpen,
  onClose,
  servicesStatus,
  isLoadingServices,
  runningServices,
  getServicesUiUrl,
  stopCompanyServices,
  isStoppingServices,
  stoppingCompany,
  isServiceRunning,
  loadRunningServices,
  loadDormantServices,
  stopAllServices,
  dormantServices,
  setShowDormantWarning,
  isClearingDormant,
  isLoadingDormant,
  clearingDormantCompany,
}: ServicesModalProps) => {
  if (!isOpen) return null;

  return (
    <div style={{ position: 'fixed', inset: 0, zIndex: 9999, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.55)' }} onClick={onClose} />
      <div style={{ position: 'relative', width: 720, maxHeight: '85vh', overflow: 'auto', background: Colors.Background.Surface.Default, borderRadius: 16, border: `2px solid ${Colors.Border.Neutral.Default}`, boxShadow: '0 24px 48px rgba(0,0,0,0.3)' }}>
        <div style={{ padding: '16px 24px', background: 'linear-gradient(135deg, rgba(220,50,47,0.9), rgba(180,30,30,0.95))', borderRadius: '14px 14px 0 0' }}>
          <Flex alignItems="center" justifyContent="space-between">
            <Flex alignItems="center" gap={12}>
              <span style={{ fontSize: 24 }}>🖥️</span>
              <div>
                <Strong style={{ color: 'white', fontSize: 16 }}>Running Services</Strong>
                <div style={{ color: 'rgba(255,255,255,0.7)', fontSize: 12 }}>Manage active child services</div>
              </div>
            </Flex>
            <button onClick={onClose} style={{ background: 'none', border: 'none', color: 'white', fontSize: 20, cursor: 'pointer', padding: 4 }}>✕</button>
          </Flex>
        </div>

        <div style={{ padding: 24 }}>
          {servicesStatus && (
            <div style={{ padding: 10, marginBottom: 16, borderRadius: 8, fontSize: 13, fontFamily: 'monospace',
              background: servicesStatus.includes('✅') ? 'rgba(115,190,40,0.12)' : servicesStatus.includes('❌') ? 'rgba(220,50,47,0.12)' : 'rgba(0,161,201,0.12)',
              border: `1px solid ${servicesStatus.includes('✅') ? Colors.Theme.Success['70'] : servicesStatus.includes('❌') ? '#dc322f' : Colors.Theme.Primary['70']}` }}>
              {servicesStatus}
            </div>
          )}

          {isLoadingServices ? (
            <Flex justifyContent="center" style={{ padding: 32 }}><span style={{ fontSize: 32 }}>⏳</span></Flex>
          ) : runningServices.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 32, opacity: 0.6 }}>
              <div style={{ fontSize: 40, marginBottom: 12 }}>🟢</div>
              <Paragraph>No services currently running.</Paragraph>
            </div>
          ) : (
            <>
              {(() => {
                const groups: Record<string, RunningService[]> = {};
                runningServices.forEach((s) => {
                  const company = s.companyName || (s.service.includes('-') ? s.service.split('-').pop() || 'Unknown' : 'Unknown');
                  if (!groups[company]) groups[company] = [];
                  groups[company].push(s);
                });
                return Object.entries(groups).map(([company, services]) => (
                  <div key={company} style={{ marginBottom: 16, border: `1px solid ${Colors.Border.Neutral.Default}`, borderRadius: 12, overflow: 'hidden' }}>
                    <div style={{ padding: '10px 16px', background: 'rgba(0,161,201,0.08)', borderBottom: `1px solid ${Colors.Border.Neutral.Default}` }}>
                      <Flex alignItems="center" justifyContent="space-between">
                        <Flex alignItems="center" gap={8}>
                          <span style={{ fontSize: 16 }}>🏢</span>
                          <a href={getServicesUiUrl(company, services[0]?.journeyType)} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'none', color: 'inherit' }}>
                            <Strong style={{ fontSize: 14, cursor: 'pointer', borderBottom: '1px dashed rgba(0,161,201,0.5)' }}>{company}</Strong>
                          </a>
                          <span style={{ fontSize: 12, opacity: 0.6 }}>({services.length} service{services.length !== 1 ? 's' : ''})</span>
                          {services[0]?.releaseStage && (
                            <span style={{ fontSize: 10, padding: '1px 6px', borderRadius: 4, background: 'rgba(108,44,156,0.15)', color: '#6c2c9c', fontFamily: 'monospace' }}>
                              stage:{services[0].releaseStage}
                            </span>
                          )}
                        </Flex>
                        <Flex gap={4}>
                          <Button onClick={() => stopCompanyServices(company)} disabled={isStoppingServices} style={{ fontSize: 12, padding: '4px 12px' }}>
                            {stoppingCompany === company ? `⏳ Stopping ${company}...` : `🛑 Stop ${company}`}
                          </Button>
                        </Flex>
                      </Flex>
                    </div>
                    <div style={{ padding: 12 }}>
                      {services.map((s) => (
                        <Flex key={s.pid} alignItems="center" justifyContent="space-between" style={{ padding: '6px 8px', borderRadius: 6, marginBottom: 4, background: isServiceRunning(s) ? 'rgba(115,190,40,0.06)' : 'rgba(220,50,47,0.06)' }}>
                          <Flex alignItems="center" gap={8}>
                            <span style={{ fontSize: 10, color: isServiceRunning(s) ? Colors.Theme.Success['70'] : '#dc322f' }}>●</span>
                            <span style={{ fontSize: 13 }}>{s.baseServiceName || s.service}</span>
                            {s.serviceVersion && (
                              <span style={{ fontSize: 9, padding: '1px 5px', borderRadius: 3, background: 'rgba(115,190,40,0.15)', color: Colors.Theme.Success['70'], fontFamily: 'monospace', fontWeight: 600 }}>
                                v{s.serviceVersion}.0.0
                              </span>
                            )}
                          </Flex>
                          <Flex alignItems="center" gap={8}>
                            <span style={{ fontSize: 10, opacity: 0.4, fontFamily: 'monospace' }}>:{s.port || '?'}</span>
                            <span style={{ fontSize: 11, opacity: 0.5, fontFamily: 'monospace' }}>PID {s.pid}</span>
                          </Flex>
                        </Flex>
                      ))}
                    </div>
                  </div>
                ));
              })()}
            </>
          )}

          <Flex gap={8} style={{ marginTop: 16 }}>
            <Button onClick={() => { loadRunningServices(); loadDormantServices(); }} disabled={isLoadingServices} style={{ flex: 1 }}>🔄 Refresh</Button>
            {runningServices.length > 0 && (
              <Button onClick={stopAllServices} disabled={isStoppingServices} style={{ flex: 1, background: 'rgba(220,50,47,0.15)', color: '#dc322f' }}>
                {isStoppingServices ? '🛑 Stopping...' : '🛑 Stop All Services'}
              </Button>
            )}
          </Flex>

          <div style={{ marginTop: 24, borderTop: `1px solid ${Colors.Border.Neutral.Default}`, paddingTop: 20 }}>
            <Flex alignItems="center" justifyContent="space-between" style={{ marginBottom: 12 }}>
              <Flex alignItems="center" gap={8}>
                <span style={{ fontSize: 18 }}>💤</span>
                <Strong style={{ fontSize: 14 }}>Dormant Services</Strong>
                <span style={{ fontSize: 12, opacity: 0.5 }}>({dormantServices.length})</span>
              </Flex>
              {dormantServices.length > 0 && (
                <Button onClick={() => setShowDormantWarning('all')} disabled={isClearingDormant} style={{ fontSize: 12, padding: '4px 14px', background: 'rgba(220,160,0,0.12)', color: '#b58900' }}>
                  {isClearingDormant ? '🧹 Clearing...' : '🧹 Clear All Dormant'}
                </Button>
              )}
            </Flex>

            {isLoadingDormant ? (
              <Flex justifyContent="center" style={{ padding: 16 }}><span style={{ fontSize: 20 }}>⏳</span></Flex>
            ) : dormantServices.length === 0 ? (
              <div style={{ textAlign: 'center', padding: 16, opacity: 0.5, fontSize: 13 }}>
                No dormant services. Services that are stopped will appear here for quick restart.
              </div>
            ) : (
              <>
                {(() => {
                  const groups: Record<string, any[]> = {};
                  dormantServices.forEach((s: any) => {
                    const company = s.companyName || 'Unknown';
                    if (!groups[company]) groups[company] = [];
                    groups[company].push(s);
                  });
                  return Object.entries(groups).map(([company, services]) => (
                    <div key={`dormant-${company}`} style={{ marginBottom: 12, border: `1px dashed rgba(181,137,0,0.4)`, borderRadius: 10, overflow: 'hidden' }}>
                      <div style={{ padding: '8px 14px', background: 'rgba(181,137,0,0.06)', borderBottom: `1px dashed rgba(181,137,0,0.3)` }}>
                        <Flex alignItems="center" justifyContent="space-between">
                          <Flex alignItems="center" gap={8}>
                            <span style={{ fontSize: 14 }}>💤</span>
                            <a href={getServicesUiUrl(company, services[0]?.journeyType)} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'none', color: 'inherit' }}>
                              <Strong style={{ fontSize: 13, cursor: 'pointer', borderBottom: '1px dashed rgba(181,137,0,0.5)' }}>{company}</Strong>
                            </a>
                            <span style={{ fontSize: 11, opacity: 0.5 }}>({services.length} dormant)</span>
                          </Flex>
                          <Button onClick={() => setShowDormantWarning(company)} disabled={clearingDormantCompany === company} style={{ fontSize: 10, padding: '2px 8px', background: 'rgba(220,160,0,0.1)', color: '#b58900' }}>
                            {clearingDormantCompany === company ? '⏳...' : '🧹 Clear'}
                          </Button>
                        </Flex>
                      </div>
                      <div style={{ padding: 10 }}>
                        {services.map((s: any, idx: number) => (
                          <Flex key={idx} alignItems="center" justifyContent="space-between" style={{ padding: '5px 8px', borderRadius: 6, marginBottom: 3, background: 'rgba(181,137,0,0.04)' }}>
                            <Flex alignItems="center" gap={8}>
                              <span style={{ fontSize: 10, color: '#b58900' }}>○</span>
                              <span style={{ fontSize: 12 }}>{s.baseServiceName || s.serviceName}</span>
                              {s.serviceVersion && (
                                <span style={{ fontSize: 9, padding: '1px 4px', borderRadius: 3, background: 'rgba(181,137,0,0.1)', color: '#b58900', fontFamily: 'monospace' }}>
                                  v{s.serviceVersion}
                                </span>
                              )}
                            </Flex>
                            <span style={{ fontSize: 10, opacity: 0.4, fontFamily: 'monospace' }}>port {s.previousPort}</span>
                          </Flex>
                        ))}
                      </div>
                    </div>
                  ));
                })()}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
