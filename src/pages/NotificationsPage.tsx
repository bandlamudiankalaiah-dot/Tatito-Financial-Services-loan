import React, { useState, useEffect } from 'react';
import { api } from '../services/api';
import { useAuth } from '../context/AuthContext';
import {
  Bell,
  CheckCircle2,
  Clock,
  CheckCheck,
  CreditCard,
  TrendingUp,
  Wifi,
  Zap,
  Activity,
  Send,
  RefreshCw,
} from 'lucide-react';

const SCENARIO_PRESETS = [
  {
    id: 'UPI_INCOMING_CREDIT',
    label: 'Incoming UPI Credit',
    amount: 2500,
    desc: 'Simulates an instant P2P UPI credit & records ledger entry.',
  },
  {
    id: 'BBPS_BILL_REMINDER',
    label: 'BBPS Power Due Alert',
    amount: 1480,
    desc: 'Dispatches an APSPDCL electricity bill reminder via BBPS.',
  },
  {
    id: 'EMI_AUTODEBIT_ALERT',
    label: 'e-NACH AutoPay Debit',
    amount: 4250,
    desc: 'Fires an automated loan EMI pre-debit clearing alert.',
  },
  {
    id: 'LOAN_SANCTION_UPDATE',
    label: 'Loan Sanction Pipeline',
    amount: 250000,
    desc: 'Moves application TF-LN-2026 to SANCTION_READY over WS.',
  },
  {
    id: 'RISK_VELOCITY_ALERT',
    label: 'Risk Shield Check',
    amount: 500,
    desc: 'Runs a real-time velocity & device fingerprint security check.',
  },
];

export const NotificationsPage: React.FC = () => {
  const { user, isAuthenticated } = useAuth();
  const [notifications, setNotifications] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<string>('all');
  const [wsLive, setWsLive] = useState<boolean>(false);
  const [sseLive, setSseLive] = useState<boolean>(false);

  const [gateways, setGateways] = useState<any[]>([]);
  const [gatewayEvents, setGatewayEvents] = useState<any[]>([]);
  const [gatewaysLoading, setGatewaysLoading] = useState<boolean>(false);
  const [scenarioBusy, setScenarioBusy] = useState<string | null>(null);
  const [scenarioFeedback, setScenarioFeedback] = useState<string>('');
  const [webhookRef, setWebhookRef] = useState<string>('UPI-SANDBOX-2026');
  const [webhookStatus, setWebhookStatus] = useState<string>('SETTLED');

  const notifyNavbar = () => {
    window.dispatchEvent(new Event('tatito:notifications-updated'));
  };

  const loadNotifications = async () => {
    if (!isAuthenticated) {
      setNotifications([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await api.getNotifications();
      setNotifications(Array.isArray(res) ? res : (res?.notifications || []));
    } catch (err) {
      console.error('Failed to load notifications', err);
    } finally {
      setLoading(false);
    }
  };

  const loadGateways = async () => {
    setGatewaysLoading(true);
    try {
      const res = await api.getLiveGateways();
      if (Array.isArray(res?.gateways)) setGateways(res.gateways);
      if (Array.isArray(res?.recent_events)) setGatewayEvents(res.recent_events);
    } catch {
      // ignore transient error
    } finally {
      setGatewaysLoading(false);
    }
  };

  useEffect(() => {
    void loadNotifications();
    void loadGateways();

    let socket: WebSocket | null = null;
    if (isAuthenticated && typeof window !== 'undefined' && 'WebSocket' in window) {
      try {
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const userIdParam = user?.id ? `?userId=${user.id}` : '';
        socket = new WebSocket(`${proto}//${window.location.host}/ws/notifications${userIdParam}`);
        socket.onopen = () => setWsLive(true);
        socket.onclose = () => setWsLive(false);
        socket.onerror = () => setWsLive(false);
        socket.onmessage = (event) => {
          try {
            const payload = JSON.parse(event.data);
            const isNotif =
              payload?.type === 'NOTIFICATION_EVENT' || payload?.event === 'NOTIFICATION_EVENT';
            if (isNotif) {
              const title = payload.data?.title || payload.title;
              const message = payload.data?.message || payload.message;
              const category = payload.data?.category || payload.category || 'payments';
              if (title && message) {
                setNotifications((prev) => [
                  {
                    id: Date.now(),
                    title,
                    message,
                    type: category,
                    category,
                    is_read: false,
                    created_at: payload.timestamp || new Date().toISOString(),
                  },
                  ...prev,
                ]);
                notifyNavbar();
              }
            }
          } catch {
            // ignore malformed messages
          }
        };
      } catch {
        setWsLive(false);
      }
    }

    let es: EventSource | null = null;
    if (typeof window !== 'undefined' && 'EventSource' in window) {
      try {
        es = new EventSource('/api/live/stream');
        es.onopen = () => setSseLive(true);
        es.onerror = () => setSseLive(false);
        es.addEventListener('market_tick', (e: MessageEvent) => {
          setSseLive(true);
          try {
            const data = JSON.parse(e.data);
            if (Array.isArray(data?.recent_events) && data.recent_events.length > 0) {
              setGatewayEvents(data.recent_events);
            }
          } catch {
            // ignore malformed frame
          }
        });
        es.addEventListener('gateway_event', (e: MessageEvent) => {
          setSseLive(true);
          try {
            const evt = JSON.parse(e.data);
            setGatewayEvents((prev) => [evt, ...prev.filter((p) => p.id !== evt.id)].slice(0, 12));
          } catch {
            // ignore malformed frame
          }
        });
      } catch {
        setSseLive(false);
      }
    }

    return () => {
      if (socket) socket.close();
      if (es) es.close();
    };
  }, [isAuthenticated, user?.id]);

  const handleMarkAsRead = async (id: number) => {
    try {
      await api.markNotificationRead(id);
      setNotifications((prev) =>
        prev.map((n) => (n.id === id ? { ...n, is_read: true } : n))
      );
      notifyNavbar();
    } catch (err) {
      console.error('Failed to mark notification read', err);
    }
  };

  const handleMarkAllRead = async () => {
    try {
      await api.markAllNotificationsRead();
    } catch {
      const unread = notifications.filter((n) => !n.is_read);
      for (const item of unread) {
        try {
          await api.markNotificationRead(item.id);
        } catch {
          // continue
        }
      }
    }
    setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
    notifyNavbar();
  };

  const handleTriggerScenario = async (preset: (typeof SCENARIO_PRESETS)[number]) => {
    if (!isAuthenticated) {
      setScenarioFeedback('Please sign in first to execute authenticated real-time API scenarios.');
      return;
    }
    setScenarioBusy(preset.id);
    setScenarioFeedback('');
    try {
      const res = await api.triggerLiveScenario({
        scenario: preset.id,
        amount: preset.amount,
      });
      setScenarioFeedback(
        `Dispatched ${preset.label} (${res.reference}) via WebSocket & SSE.`
      );
      if (res.notification) {
        setNotifications((prev) => {
          const exists = prev.some((n) => n.id === res.notification.id);
          return exists ? prev : [res.notification, ...prev];
        });
      }
      if (res.event) {
        setGatewayEvents((prev) =>
          [res.event, ...prev.filter((p) => p.id !== res.event.id)].slice(0, 12)
        );
      }
      notifyNavbar();
    } catch (err: any) {
      setScenarioFeedback(err?.message || 'Scenario dispatch failed.');
    } finally {
      setScenarioBusy(null);
    }
  };

  const handleSimulateWebhook = async (e: React.FormEvent) => {
    e.preventDefault();
    setScenarioBusy('WEBHOOK');
    setScenarioFeedback('');
    try {
      const res = await api.sendGatewayWebhook({
        transaction_ref: webhookRef.trim() || `UPI-REF-${Date.now().toString().slice(-4)}`,
        status: webhookStatus,
        event_type: 'PAYMENT_STATUS_CALLBACK',
        amount: 1500,
      });
      setScenarioFeedback(
        `Webhook callback accepted for ${res.transaction_ref} → ${res.gateway_status}.`
      );
      if (res.event) {
        setGatewayEvents((prev) =>
          [res.event, ...prev.filter((p) => p.id !== res.event.id)].slice(0, 12)
        );
      }
    } catch (err: any) {
      setScenarioFeedback(err?.message || 'Webhook delivery failed.');
    } finally {
      setScenarioBusy(null);
    }
  };

  const filteredNotifications = notifications.filter((item) => {
    const kind = (item.type || item.category || '').toLowerCase();
    if (filter === 'unread') return !item.is_read;
    if (filter === 'loans') return kind.includes('loan');
    if (filter === 'investments') return kind.includes('stock') || kind.includes('invest');
    if (filter === 'payments') return kind.includes('pay') || kind.includes('wallet') || kind.includes('upi');
    return true;
  });

  const getIcon = (type: string) => {
    const lower = type?.toLowerCase() || '';
    if (lower.includes('loan')) return <CheckCircle2 className="w-5 h-5 text-[#003366] dark:text-teal-300" />;
    if (lower.includes('stock') || lower.includes('invest')) return <TrendingUp className="w-5 h-5 text-teal-600" />;
    if (lower.includes('pay') || lower.includes('wallet') || lower.includes('upi')) return <CreditCard className="w-5 h-5 text-emerald-600" />;
    return <Bell className="w-5 h-5 text-blue-600 dark:text-teal-400" />;
  };

  return (
    <div className="min-h-screen bg-slate-50 py-8 px-4 sm:px-6 lg:px-8">
      <div className="max-w-5xl mx-auto space-y-6">
        {/* Header */}
        <div className="bg-white rounded-2xl border border-slate-200/80 p-6 sm:p-8 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2.5 flex-wrap">
              <div className="w-10 h-10 rounded-xl bg-blue-50 text-[#003366] dark:text-teal-300 flex items-center justify-center">
                <Bell className="w-5 h-5" />
              </div>
              <h1 className="text-2xl font-bold text-slate-900 tracking-tight">Notification &amp; Real-Time Event Center</h1>
              <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold flex items-center gap-1 border ${
                wsLive
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-slate-100 text-slate-500 border-slate-200'
              }`}>
                <Wifi className="w-3 h-3" /> {wsLive ? 'WS LIVE' : 'WS STANDBY'}
              </span>
              <span className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold flex items-center gap-1 border ${
                sseLive
                  ? 'bg-teal-50 text-teal-700 border-teal-200'
                  : 'bg-slate-100 text-slate-500 border-slate-200'
              }`}>
                <Activity className="w-3 h-3" /> {sseLive ? 'SSE STREAM' : 'SSE POLLING'}
              </span>
            </div>
            <p className="text-xs text-slate-500 mt-1">
              Real-time loan sanctions, EMI debit alerts, UPI callbacks, and partner API gateway telemetry
            </p>
          </div>

          {isAuthenticated && (
            <button
              onClick={handleMarkAllRead}
              className="px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors flex items-center gap-1.5 self-start sm:self-auto"
            >
              <CheckCheck className="w-4 h-4 text-slate-600" />
              Mark all as read
            </button>
          )}
        </div>

        {/* Real-Time API Scenarios & Webhook Gate Simulator */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 bg-white rounded-2xl border border-slate-200/80 p-6 shadow-sm space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Zap className="w-4 h-4 text-teal-600" />
                <h2 className="text-sm font-bold text-slate-900">Real-Time API Scenarios Simulator (Sandbox)</h2>
              </div>
              <span className="text-[11px] font-mono text-slate-400">POST /api/live/scenarios/trigger</span>
            </div>

            {scenarioFeedback && (
              <div className="p-2.5 rounded-lg bg-teal-50 border border-teal-200 text-xs text-teal-900 font-medium">
                {scenarioFeedback}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {SCENARIO_PRESETS.map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  disabled={scenarioBusy === preset.id}
                  onClick={() => void handleTriggerScenario(preset)}
                  className="p-3 rounded-xl border border-slate-200 hover:border-teal-400 hover:bg-teal-50/30 text-left transition-colors disabled:opacity-60 cursor-pointer"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-bold text-slate-900">{preset.label}</span>
                    <span className="text-[11px] font-mono text-teal-700 font-semibold">
                      {scenarioBusy === preset.id ? 'Sending...' : 'Trigger →'}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1">{preset.desc}</p>
                </button>
              ))}
            </div>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200/80 p-6 shadow-sm space-y-4">
            <div className="flex items-center gap-2">
              <Send className="w-4 h-4 text-teal-600" />
              <h2 className="text-sm font-bold text-slate-900">Partner Webhook Gate</h2>
            </div>
            <p className="text-[11px] text-slate-500">
              Dispatch a payment gateway callback event to <code className="font-mono">/api/live/webhooks/gateway</code> and watch SSE + WS broadcast.
            </p>
            <form onSubmit={handleSimulateWebhook} className="space-y-3 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Transaction Reference</label>
                <input
                  type="text"
                  value={webhookRef}
                  onChange={(e) => setWebhookRef(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-200 rounded-lg font-mono text-xs"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Gateway Status</label>
                <select
                  value={webhookStatus}
                  onChange={(e) => setWebhookStatus(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-200 rounded-lg bg-white text-xs font-medium"
                >
                  <option value="SETTLED">SETTLED</option>
                  <option value="DEMO_SUCCESS">DEMO_SUCCESS</option>
                  <option value="PENDING">PENDING</option>
                  <option value="FAILED">FAILED</option>
                  <option value="REFUNDED">REFUNDED</option>
                </select>
              </div>
              <button
                type="submit"
                disabled={scenarioBusy === 'WEBHOOK'}
                className="w-full py-2 bg-slate-900 hover:bg-slate-800 text-white font-semibold rounded-lg transition-colors cursor-pointer disabled:opacity-60"
              >
                {scenarioBusy === 'WEBHOOK' ? 'Sending Callback...' : 'Send Gateway Callback'}
              </button>
            </form>
          </div>
        </div>

        {/* Partner API Gateways Telemetry & Live Event Log */}
        <div className="bg-white rounded-2xl border border-slate-200/80 p-6 shadow-sm space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Real-Time Partner API Gateways ({gateways.length})</h2>
              <p className="text-[11px] text-slate-500">Circuit-breaker &amp; latency telemetry across NPCI, BBPS, Market Feed, CIBIL, e-NACH &amp; Event Bus</p>
            </div>
            <button
              type="button"
              onClick={() => void loadGateways()}
              className="px-3 py-1.5 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${gatewaysLoading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
            {gateways.map((gw) => (
              <div key={gw.id} className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-slate-900 truncate">{gw.name}</span>
                  <span className={`px-1.5 py-0.5 rounded text-[10px] font-mono font-bold ${
                    gw.mode === 'LIVE'
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      : 'bg-amber-50 text-amber-800 border border-amber-200'
                  }`}>
                    {gw.mode}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px] text-slate-500 font-mono">
                  <span>{gw.protocol}</span>
                  <span>{gw.latency_ms}ms · {gw.circuit_state}</span>
                </div>
              </div>
            ))}
          </div>

          {gatewayEvents.length > 0 && (
            <div className="pt-2 border-t border-slate-100 space-y-2">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Live Stream Events</div>
              <div className="space-y-1.5 max-h-44 overflow-y-auto">
                {gatewayEvents.map((ev) => (
                  <div key={ev.id} className="p-2 rounded-lg bg-slate-50 border border-slate-100 text-[11px] flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <span className="font-mono font-bold text-teal-700 mr-2">{ev.event_type}</span>
                      <span className="text-slate-700">{ev.message}</span>
                    </div>
                    <span className="font-mono text-slate-400 shrink-0">{ev.reference}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Filters */}
        <div className="flex items-center gap-2 overflow-x-auto pb-1 text-xs">
          {[
            { id: 'all', label: 'All Alerts' },
            { id: 'unread', label: 'Unread Only' },
            { id: 'loans', label: 'Loans & EMI' },
            { id: 'investments', label: 'Investments & SIP' },
            { id: 'payments', label: 'Wallet & Payments' },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setFilter(tab.id)}
              className={`px-3.5 py-1.5 rounded-full font-medium transition-all shrink-0 ${
                filter === tab.id
                  ? 'bg-[#003366] dark:bg-teal-700 text-white shadow-xs'
                  : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-50'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {/* Notifications List */}
        <div className="bg-white rounded-2xl border border-slate-200/80 shadow-sm divide-y divide-slate-100 overflow-hidden">
          {!isAuthenticated ? (
            <div className="p-10 text-center text-xs text-slate-500">
              Sign in to view your persisted personal notification inbox and trigger authenticated scenario alerts.
            </div>
          ) : loading ? (
            <div className="p-12 text-center text-xs text-slate-400">Loading notifications...</div>
          ) : filteredNotifications.length === 0 ? (
            <div className="p-12 text-center">
              <Bell className="w-8 h-8 text-slate-300 mx-auto mb-2" />
              <div className="text-sm font-semibold text-slate-700">No notifications found</div>
              <p className="text-xs text-slate-400 mt-0.5">You're all caught up on your account alerts.</p>
            </div>
          ) : (
            filteredNotifications.map((notif) => (
              <div
                key={notif.id}
                className={`p-5 transition-colors flex items-start gap-4 ${
                  notif.is_read ? 'bg-white' : 'bg-blue-50/40'
                }`}
              >
                <div className="w-10 h-10 rounded-xl bg-slate-100 flex items-center justify-center shrink-0 mt-0.5">
                  {getIcon(notif.type || notif.category)}
                </div>

                <div className="flex-1 min-w-0">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="text-sm font-semibold text-slate-900">{notif.title}</h3>
                    <span className="text-[11px] text-slate-400 flex items-center gap-1 shrink-0 font-mono">
                      <Clock className="w-3 h-3" />
                      {new Date(notif.created_at).toLocaleDateString('en-IN', {
                        month: 'short',
                        day: 'numeric',
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>

                  <p className="text-xs text-slate-600 mt-1 leading-relaxed">{notif.message}</p>

                  <div className="mt-3 flex items-center gap-3">
                    <span className="text-[10px] font-mono uppercase px-2 py-0.5 bg-slate-100 text-slate-600 rounded">
                      {notif.type || notif.category || 'system'}
                    </span>
                    {!notif.is_read && (
                      <button
                        onClick={() => handleMarkAsRead(notif.id)}
                        className="text-[11px] font-semibold text-[#003366] dark:text-teal-300 hover:underline"
                      >
                        Mark as read
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
