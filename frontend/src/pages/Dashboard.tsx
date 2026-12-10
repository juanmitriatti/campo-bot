import { useState, useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { apiRequest } from '../api/client';
import { useAuth } from '../context/AuthContext';
import Navbar from '../components/Navbar';
import Sidebar from '../components/layout/Sidebar';
import ContextPickers from '../components/layout/ContextPickers';
import BottomNav from '../components/layout/BottomNav';
import MoreSheet from '../components/layout/MoreSheet';
import OverviewPage from '../components/overview/OverviewPage';
import DataAnalysisPage from '../components/analysis/DataAnalysisPage';
import ObservationTable from '../components/ObservationTable';
import ScoutingTable from '../components/ScoutingTable';
import ActivityTable from '../components/ActivityTable';
import ExpenseTable from '../components/ExpenseTable';
import IncomeTable from '../components/IncomeTable';
import ReportTable from '../components/ReportTable';
import ApplicationOrdersTable from '../components/ApplicationOrdersTable';
import StockTable from '../components/StockTable';
import LivestockTab, { type LivestockSubTab } from '../components/LivestockTab';
import DocumentsTable from '../components/DocumentsTable';
import HarvestLoadsTable from '../components/HarvestLoadsTable';
import ChannelLinking from '../components/ChannelLinking';
import ChannelCards, { type VerificationStatus } from '../components/ChannelCards';
import CategoriesTab from '../components/CategoriesTab';
import FieldsTab from '../components/FieldsTab';
import { reviewTarget } from '../components/overview/review-target';
import type { Finding } from '../hooks/useReviewFindings';
import SharingTab from '../components/sharing/SharingTab';
import RemindersTab from '../components/RemindersTab';
import PaywallModal from '../components/billing/PaywallModal';
import { fetchSubscription, type SubscriptionStatus } from '../api/subscription';
import { usePendingInvite } from '../hooks/usePendingInvite';
import { ChannelSetupProvider } from '../context/ChannelSetupContext';
import type { DashboardView } from '../components/layout/nav-model';

const viewFeatureMap: Record<DashboardView, string | null> = {
  overview: null,
  fields: null,
  expenses: 'expenses',
  incomes: 'incomes',
  activities: 'agronomy',
  observations: 'agronomy',
  scoutings: 'agronomy',
  reports: 'expenses',
  orders: 'agronomy',
  harvests: 'agronomy',
  stock: 'stock',
  livestock: 'livestock',
  documents: 'documents',
  categories: null,
  reminders: null,
  account: null,
  analysis: 'data_analysis',
  sharing: null, // DSH-20: salir de un campo compartido no depende del plan
};

export default function Dashboard() {
  const { user, features } = useAuth();
  const location = useLocation();
  const [view, setView] = useState<DashboardView>('overview');
  // When the user clicks a row in the overview "Actividad reciente" feed,
  // we remember which row to scroll-to + highlight in the target table.
  const [highlight, setHighlight] = useState<{ view: DashboardView; id: number } | null>(null);
  // When the user clicks the "stock bajo" alert in the overview banner,
  // open the Stock tab with the low-stock filter pre-checked.
  const [stockLowStockOnly, setStockLowStockOnly] = useState(false);
  // Atajo al importador de hacienda desde el Resumen.
  const [livestockSubTab, setLivestockSubTab] = useState<LivestockSubTab>('groups');
  useEffect(() => { if (view !== 'livestock') setLivestockSubTab('groups'); }, [view]);
  // A dónde mandó un aviso de "Para revisar" (filtro de Actividades / foco en Campos).
  const [activityFilter, setActivityFilter] = useState<{ plotId: number; eventType: string } | null>(null);
  const [fieldsFocus, setFieldsFocus] = useState<{ plotId?: number; fieldId?: number } | null>(null);
  useEffect(() => {
    if (view !== 'activities') setActivityFilter(null);
    if (view !== 'fields') setFieldsFocus(null);
  }, [view]);
  // One-shot welcome toast after registering. Register page leaves a flag in
  // sessionStorage; we read it once on mount, show the message, then clear.
  const [welcomeEmail, setWelcomeEmail] = useState<string | null>(null);
  // Onboarding guiado (Jul 2026): el bot SOLO funciona por WhatsApp/Telegram
  // (REQUIRE_VERIFIED_CHANNEL) pero la vinculación vivía escondida en "Mi
  // cuenta" — el usuario se registraba, caía a un dashboard vacío y nadie le
  // decía el paso siguiente. true = sin ningún canal verificado.
  const [needsChannel, setNeedsChannel] = useState(false);
  // null = todavía no sabemos. Lo usa la invitación pendiente del link de registro.
  const [whatsappVerified, setWhatsappVerified] = useState<boolean | null>(null);
  const pendingInvite = usePendingInvite(whatsappVerified);
  // Mobile "Más" sheet — the other 9 destinations that no longer fit (and never
  // fitted) in the bottom bar.
  const [moreOpen, setMoreOpen] = useState(false);
  // Observaciones is a sub-tab of Actividades now, not its own nav destination.
  const [activityTab, setActivityTab] = useState<'activities' | 'observations'>('activities');
  // Estado de suscripción: decide el paywall de prueba vencida. null = todavía
  // no sabemos → NO bloqueamos (un fetch lento no puede parecer un vencimiento).
  const [sub, setSub] = useState<SubscriptionStatus | null>(null);

  const refreshChannelStatus = async () => {
    try {
      const s = await apiRequest<{ whatsapp_verified: boolean; telegram_verified: boolean }>('/verify/status');
      setNeedsChannel(!s.whatsapp_verified && !s.telegram_verified);
      setWhatsappVerified(s.whatsapp_verified);
    } catch { /* sin señal: no mostramos el banner */ }
  };

  // La sección del Resumen sigue a la vista unos segundos después de vincular,
  // para que se lea el "✅ ¡Listo!" de la tarjeta antes de que desaparezca.
  const [showChannelSetup, setShowChannelSetup] = useState(false);
  useEffect(() => {
    if (needsChannel) { setShowChannelSetup(true); return; }
    const t = setTimeout(() => setShowChannelSetup(false), 4000);
    return () => clearTimeout(t);
  }, [needsChannel]);

  const handleChannelStatus = (s: VerificationStatus) => {
    setNeedsChannel(!s.whatsapp_verified && !s.telegram_verified);
    setWhatsappVerified(s.whatsapp_verified);
  };

  useEffect(() => {
    let postRegister = false;
    try {
      const flag = sessionStorage.getItem('campo:postRegisterToast');
      if (flag) {
        postRegister = true;
        setWelcomeEmail(flag);
        sessionStorage.removeItem('campo:postRegisterToast');
      }
    } catch { /* ignore */ }
    // Recién registrado → directo al paso de conexión, no al dashboard vacío.
    if (postRegister) setView('account');
    // FIX M2: navegar desde /chat con { state: { view: 'account' } } abre la vista correcta.
    else if ((location.state as { view?: string } | null)?.view === 'account') setView('account');
    void refreshChannelStatus();
    fetchSubscription().then(setSub).catch(() => setSub(null));
  }, []);

  // Al salir de "Mi cuenta" re-chequeamos: si acaba de vincular, el banner
  // desaparece sin recargar la página.
  useEffect(() => {
    if (view !== 'account') void refreshChannelStatus();
  }, [view]);

  useEffect(() => {
    const required = viewFeatureMap[view];
    if (required && !features.includes(required)) {
      setView('overview');
    }
  }, [view, features]);

  const handleRecentItemClick = (type: 'expense' | 'income' | 'activity', id: number) => {
    const target: DashboardView = type === 'expense' ? 'expenses' : type === 'income' ? 'incomes' : 'activities';
    setHighlight({ view: target, id });
    setView(target);
  };

  const handleGoToStock = ({ lowStockOnly }: { lowStockOnly: boolean }) => {
    setStockLowStockOnly(lowStockOnly);
    setView('stock');
  };

  const handleGoToLivestock = () => {
    setStockLowStockOnly(false);
    setView('livestock');
  };

  /** "Para revisar" → la pantalla donde se ve lo que el aviso dice (review-target.ts). */
  const handleOpenReviewRef = (finding: Finding) => {
    const target = reviewTarget(finding);
    if (!target) return;
    if (target.view === 'activities') {
      setActivityTab('activities');
      if ('highlightId' in target) setHighlight({ view: 'activities', id: target.highlightId });
      else setActivityFilter({ plotId: target.plotId, eventType: target.eventType });
    } else if (target.view === 'expenses') {
      setHighlight({ view: 'expenses', id: target.highlightId });
    } else if (target.view === 'livestock') {
      setLivestockSubTab(target.subTab);
    } else {
      setFieldsFocus(target);
    }
    setView(target.view);
  };

  // Once we navigate into the target view, consume the highlight after the
  // child table renders so it doesn't persist on next visit.
  const highlightForView = highlight?.view === view ? highlight.id : undefined;

  /**
   * Prueba vencida → el board queda borroso detrás de un modal de pago.
   *
   * "Mi cuenta" se exceptúa: ahí viven el checkout, exportar datos y eliminar
   * la cuenta. Bloquear eso también dejaría al usuario encerrado sin forma de
   * pagar ni de llevarse lo suyo. Y si los pagos están apagados
   * (`payments_enabled=false`) no hay nada que ofrecer: no lo encerramos.
   */
  const paywalled = Boolean(
    sub && sub.access_mode === 'trial_expired_readonly' && sub.payments_enabled && view !== 'account',
  );

  if (!user) return null;

  const renderContent = () => {
    switch (view) {
      case 'overview':
        return (
          <>
          {/* Sin ningún canal, el Resumen arranca por el paso que falta: vincular
              acá mismo, sin mandar al usuario a buscarlo en Mi cuenta. */}
          {showChannelSetup && (
            <section className="mb-6">
              <h2 className="text-xl font-bold text-gray-800 dark:text-gray-100">Conectá tu WhatsApp o Telegram</h2>
              <p className="text-sm text-gray-500 dark:text-gray-300 mt-1 mb-4">
                El asistente funciona por chat: vinculá al menos uno para empezar a cargar tus datos.
              </p>
              <ChannelCards onStatusChange={handleChannelStatus} />
            </section>
          )}
          <OverviewPage
            onGoToAccount={() => setView('account')}
            onRecentItemClick={handleRecentItemClick}
            onGoToStock={handleGoToStock}
            onGoToLivestock={handleGoToLivestock}
            onImportLivestock={features.includes('livestock') ? () => { setLivestockSubTab('import'); setView('livestock'); } : undefined}
            onGoToActivities={() => setView('activities')}
            onGoToFields={() => setView('fields')}
            onGoToIncomes={() => setView('incomes')}
            onGoToReminders={() => setView('reminders')}
            onOpenReviewRef={handleOpenReviewRef}
          />
          </>
        );
      case 'analysis':
        return <DataAnalysisPage />;
      case 'fields':
        return <FieldsTab focusPlotId={fieldsFocus?.plotId} focusFieldId={fieldsFocus?.fieldId} />;
      case 'sharing':
        return <SharingTab />;
      case 'expenses':
        return (
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700">
            <ExpenseTable highlightId={highlightForView} />
          </div>
        );
      case 'incomes':
        return (
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700">
            <IncomeTable highlightId={highlightForView} />
          </div>
        );
      // Actividades y Observaciones comparten destino: para quien le dicta al
      // bot, una observación ES un registro del lote. Eran dos tablas casi
      // iguales en dos lugares distintos del menú.
      case 'activities':
      case 'observations': {
        const tab = view === 'observations' ? 'observations' : activityTab;
        const tabs: Array<{ key: 'activities' | 'observations'; label: string }> = [
          { key: 'activities', label: 'Actividades' },
          { key: 'observations', label: 'Observaciones' },
        ];
        return (
          <div>
            <div className="flex items-center gap-1 border-b border-gray-200 dark:border-gray-700 mb-4">
              {tabs.map(t => {
                const isActive = t.key === tab;
                return (
                  <button
                    key={t.key}
                    type="button"
                    onClick={() => { setActivityTab(t.key); if (view === 'observations') setView('activities'); }}
                    aria-current={isActive ? 'page' : undefined}
                    className={`px-3 py-2 text-sm font-medium transition-colors -mb-px border-b-2 ${
                      isActive
                        ? 'border-campo-600 text-campo-700 dark:text-campo-400'
                        : 'border-transparent text-gray-500 dark:text-gray-300 hover:text-gray-700 dark:hover:text-gray-100'
                    }`}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
            <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700">
              {tab === 'activities'
                ? <ActivityTable highlightId={highlightForView} initialPlotId={activityFilter?.plotId} initialEventType={activityFilter?.eventType} />
                : <ObservationTable />}
            </div>
          </div>
        );
      }
      case 'scoutings':
        return (
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700">
            <ScoutingTable />
          </div>
        );
      case 'orders':
        return (
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700">
            <ApplicationOrdersTable />
          </div>
        );
      case 'reports':
        return (
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700">
            <ReportTable />
          </div>
        );
      case 'stock':
        return (
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700">
            <StockTable initialLowStockOnly={stockLowStockOnly} />
          </div>
        );
      case 'livestock':
        return <LivestockTab initialSubTab={livestockSubTab} onGoToFields={() => setView('fields')} />;
      case 'documents':
        return (
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700">
            <DocumentsTable />
          </div>
        );
      case 'harvests':
        return (
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-sm border border-gray-200 dark:border-gray-700">
            <HarvestLoadsTable />
          </div>
        );
      case 'categories':
        return <CategoriesTab />;
      case 'reminders':
        return <RemindersTab />;
      case 'account':
        return <ChannelLinking />;
    }
  };

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950 text-gray-900 dark:text-gray-100">
      <Navbar onUserClick={() => setView('account')} context={<ContextPickers view={view === 'activities' && activityTab === 'observations' ? 'observations' : view} />} />

      {welcomeEmail && (
        <div className="bg-campo-50 dark:bg-campo-900/30 border-b border-campo-200 dark:border-campo-800 text-campo-800 dark:text-campo-200 text-sm">
          <div className="max-w-6xl mx-auto px-4 py-2.5 flex items-center justify-between gap-3">
            <span>
              <span className="font-semibold">¡Bienvenido!</span> Te mandamos un email a <span className="font-mono">{welcomeEmail}</span> para verificar tu cuenta.
            </span>
            <button
              type="button"
              onClick={() => setWelcomeEmail(null)}
              className="text-campo-700 dark:text-campo-300 hover:text-campo-900 dark:hover:text-campo-100 transition-colors"
              aria-label="Cerrar"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {pendingInvite.notice && (
        <div className={`border-b text-sm ${pendingInvite.notice.kind === 'error'
          ? 'bg-red-50 dark:bg-red-900/30 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200'
          : 'bg-campo-50 dark:bg-campo-900/30 border-campo-200 dark:border-campo-800 text-campo-800 dark:text-campo-200'}`}>
          <div className="max-w-6xl mx-auto px-4 py-2.5 flex items-center justify-between gap-3">
            <span>{pendingInvite.notice.kind === 'joined' ? '🤝 ' : ''}{pendingInvite.notice.text}</span>
            <button
              type="button"
              onClick={pendingInvite.dismiss}
              className="opacity-70 hover:opacity-100 transition-opacity"
              aria-label="Cerrar"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {needsChannel && view !== 'account' && view !== 'overview' && (
        <div className="bg-amber-50 dark:bg-amber-900/30 border-b border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200 text-sm">
          <div className="max-w-6xl mx-auto px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap">
            <span>
              <span className="font-semibold">⚠️ Te falta un paso:</span> el asistente funciona por WhatsApp o Telegram y todavía no conectaste el tuyo.
            </span>
            <button
              type="button"
              onClick={() => setView('account')}
              className="shrink-0 px-3 py-1 rounded-md bg-amber-600 hover:bg-amber-700 text-white font-medium transition-colors"
            >
              Conectar ahora
            </button>
          </div>
        </div>
      )}

      <div
        className={`flex ${paywalled ? 'blur-sm pointer-events-none select-none' : ''}`}
        aria-hidden={paywalled}
      >
        <Sidebar active={view} onChange={setView} features={features} />

        <main className="flex-1 min-w-0 px-4 md:px-8 py-6 pb-20 md:pb-6">
          <ChannelSetupProvider value={{ needsChannel, goToAccount: () => setView('account') }}>
            {renderContent()}
          </ChannelSetupProvider>
        </main>
      </div>

      {paywalled && sub && (
        <PaywallModal status={sub} onGoToAccount={() => { setMoreOpen(false); setView('account'); }} />
      )}

      {/* Con el paywall arriba, la barra inferior no se renderiza: navega a
          vistas bloqueadas y en mobile compite por el z-index con el modal. */}
      {!paywalled && (
        <>
          <BottomNav
            active={view}
            onChange={v => { setMoreOpen(false); setView(v); }}
            features={features}
            moreOpen={moreOpen}
            onOpenMore={() => setMoreOpen(true)}
          />

          <MoreSheet
            open={moreOpen}
            active={view}
            features={features}
            onSelect={setView}
            onClose={() => setMoreOpen(false)}
          />
        </>
      )}
    </div>
  );
}
