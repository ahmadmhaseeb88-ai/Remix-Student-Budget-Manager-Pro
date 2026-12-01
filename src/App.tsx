/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect } from 'react';
import { User, Transaction } from './types';
import { api } from './services/api';
import { Navbar } from './components/Navbar';
import { Sidebar } from './components/Sidebar';
import { AuthModal } from './components/AuthModal';
import { QuickAddModal } from './components/QuickAddModal';
import { VoiceExpenseModal } from './components/VoiceExpenseModal';

import { LandingView } from './views/LandingView';
import { DashboardView } from './views/DashboardView';
import { TransactionsView } from './views/TransactionsView';
import { BudgetsView } from './views/BudgetsView';
import { SemesterPlannerView } from './views/SemesterPlannerView';
import { SavingsGoalsView } from './views/SavingsGoalsView';
import { CamScannerView } from './views/CamScannerView';
import { AiCoachView } from './views/AiCoachView';
import { BillsRemindersView } from './views/BillsRemindersView';
import { ReportsView } from './views/ReportsView';
import { SubscriptionsView } from './views/SubscriptionsView';
import { AdminView } from './views/AdminView';
import { SettingsView } from './views/SettingsView';
import { SmsSyncView } from './views/SmsSyncView';
import { FamilySharingView } from './views/FamilySharingView';

import { LanguageProvider } from './context/LanguageContext';
import { ShieldCheck, X } from 'lucide-react';

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [sessionChecking, setSessionChecking] = useState<boolean>(true);
  const [activeView, setActiveView] = useState<string>('landing');
  const [refreshKey, setRefreshKey] = useState<number>(0);
  const [authNotice, setAuthNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Modals
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [authModalMode, setAuthModalMode] = useState<'login' | 'register'>('login');
  const [quickAddModalOpen, setQuickAddModalOpen] = useState(false);
  const [quickAddType, setQuickAddType] = useState<'expense' | 'income'>('expense');
  const [quickAddPrefill, setQuickAddPrefill] = useState<Partial<Transaction> | undefined>(undefined);
  const [voiceModalOpen, setVoiceModalOpen] = useState(false);

  // Restore HttpOnly cookie session on mount & strictly guard private routes
  useEffect(() => {
    const pathname = window.location.pathname.toLowerCase().replace(/\/+$/, '') || '/';
    const params = new URLSearchParams(window.location.search);
    const authParam = params.get('auth');
    const viewParam = params.get('view');

    const knownViews = new Set([
      'dashboard',
      'transactions',
      'budgets',
      'semester',
      'goals',
      'family',
      'camscanner',
      'sms',
      'coach',
      'bills',
      'reports',
      'subscriptions',
      'admin',
      'settings',
    ]);

    const normalizedPathView = pathname.replace(/^\//, '');
    const requestedAuthMode =
      authParam === 'register' || pathname === '/register' || pathname === '/signup' || pathname === '/auth/register'
        ? 'register'
        : authParam === 'login' || pathname === '/login' || pathname === '/signin' || pathname === '/auth/login'
        ? 'login'
        : null;

    if (pathname !== '/' || authParam || viewParam) {
      window.history.replaceState({}, '', '/');
    }

    let cancelled = false;

    api
      .getMe()
      .then((res) => {
        if (cancelled) return;
        setUser(res.user);
        if (viewParam && knownViews.has(viewParam)) {
          if (viewParam === 'admin' && res.user.role !== 'admin') {
            setActiveView('dashboard');
          } else {
            setActiveView(viewParam);
          }
        } else if (knownViews.has(normalizedPathView)) {
          if (normalizedPathView === 'admin' && res.user.role !== 'admin') {
            setActiveView('dashboard');
          } else {
            setActiveView(normalizedPathView);
          }
        } else {
          setActiveView('dashboard');
        }
      })
      .catch(() => {
        if (cancelled) return;
        api.clearAuth();
        setUser(null);
        setActiveView('landing');
        if (requestedAuthMode) {
          setAuthModalMode(requestedAuthMode);
          setAuthModalOpen(true);
        } else if (knownViews.has(normalizedPathView) || (viewParam && knownViews.has(viewParam))) {
          setAuthNotice({
            type: 'error',
            text: 'Please sign in with your own Gmail or account to access your private workspace.',
          });
          setAuthModalMode('login');
          setAuthModalOpen(true);
        }
      })
      .finally(() => {
        if (!cancelled) setSessionChecking(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const showNotice = (type: 'success' | 'error', text: string) => {
    setAuthNotice({ type, text });
    window.setTimeout(() => {
      setAuthNotice((prev) => (prev?.text === text ? null : prev));
    }, 5000);
  };

  const handleNavigate = (view: string) => {
    if (!user && view !== 'landing') {
      setAuthModalMode('login');
      setAuthModalOpen(true);
      return;
    }
    if (view === 'admin' && user?.role !== 'admin') {
      showNotice('error', 'Administrator privilege is required to access that page.');
      setActiveView('dashboard');
      return;
    }
    setActiveView(view);
  };

  const handleAuthSuccess = (authenticatedUser: User, message?: string) => {
    setUser(authenticatedUser);
    setActiveView('dashboard');
    setAuthModalOpen(false);
    setRefreshKey((k) => k + 1);
    if (message) {
      showNotice('success', message);
    }
  };

  const handleLogout = async () => {
    await api.logout().catch(() => api.clearAuth());
    setUser(null);
    setActiveView('landing');
    showNotice('success', 'Signed out securely. Your private session has been closed.');
  };

  const handleOpenAuth = (mode: 'login' | 'register' = 'login') => {
    setAuthModalMode(mode);
    setAuthModalOpen(true);
  };

  const handleExploreDemo = () => {
    handleOpenAuth('login');
  };

  const handleOpenQuickAdd = (type: 'expense' | 'income' = 'expense', prefill?: Partial<Transaction>) => {
    if (!user) {
      handleOpenAuth('login');
      return;
    }
    setQuickAddType(type);
    setQuickAddPrefill(prefill);
    setQuickAddModalOpen(true);
  };

  const handleOpenVoice = () => {
    if (!user) {
      handleOpenAuth('login');
      return;
    }
    setVoiceModalOpen(true);
  };

  const handleOpenScanner = () => {
    if (!user) {
      handleOpenAuth('login');
      return;
    }
    setActiveView('camscanner');
  };

  const handleTransactionCreated = () => {
    setRefreshKey((k) => k + 1);
  };

  const handleConvertToTransactionFromScanner = (draft: Partial<Transaction>) => {
    handleOpenQuickAdd('expense', draft);
  };

  if (sessionChecking) {
    return (
      <LanguageProvider>
        <div className="min-h-screen bg-slate-50 flex flex-col items-center justify-center p-6 text-center">
          <div className="w-12 h-12 rounded-2xl bg-indigo-600/10 border border-indigo-200 flex items-center justify-center mb-4">
            <ShieldCheck className="w-6 h-6 text-indigo-600 animate-pulse" />
          </div>
          <div className="w-8 h-8 border-4 border-indigo-600/20 border-t-indigo-600 rounded-full animate-spin" />
          <h2 className="mt-4 text-sm font-extrabold text-slate-900">Verifying Private Session...</h2>
          <p className="text-xs text-slate-500 mt-1">
            Restoring encrypted PaisaTrack AI workspace securely
          </p>
        </div>
      </LanguageProvider>
    );
  }

  return (
    <LanguageProvider>
      <div className="min-h-screen bg-slate-50 flex flex-col font-sans text-slate-900 selection:bg-indigo-500 selection:text-white">
        {/* Top Navbar */}
        <Navbar
          user={user}
          onOpenQuickAdd={(type) => handleOpenQuickAdd(type || 'expense')}
          onOpenVoice={handleOpenVoice}
          onOpenScanner={handleOpenScanner}
          onNavigate={handleNavigate}
          onLogout={handleLogout}
          onOpenAuth={handleOpenAuth}
          activeView={activeView}
        />

        {/* Global Auth & Privacy Toast Notification */}
        {authNotice && (
          <div className="max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 pt-4">
            <div
              className={`px-4 py-3 rounded-xl border text-xs font-semibold flex items-center justify-between gap-3 shadow-xs ${
                authNotice.type === 'success'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : 'bg-rose-50 border-rose-200 text-rose-900'
              }`}
            >
              <span>{authNotice.text}</span>
              <button
                type="button"
                onClick={() => setAuthNotice(null)}
                className="p-0.5 rounded hover:bg-black/5"
                aria-label="Dismiss notification"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}

        {/* Main Workspace Frame */}
        <div className="flex-1 flex max-w-7xl w-full mx-auto">
          {/* Desktop Sidebar (Rendered only when user is authenticated) */}
          {user && (
            <Sidebar
              activeView={activeView}
              onNavigate={handleNavigate}
              user={user}
            />
          )}

          {/* Primary Content Viewport */}
          <main className="flex-1 p-4 sm:p-6 lg:p-8 min-w-0 pb-24 lg:pb-8">
            {!user || activeView === 'landing' ? (
              <LandingView
                onOpenAuth={handleOpenAuth}
                onExploreDemo={handleExploreDemo}
              />
            ) : activeView === 'dashboard' ? (
              <DashboardView
                key={refreshKey}
                user={user}
                onOpenQuickAdd={(type) => handleOpenQuickAdd(type || 'expense')}
                onOpenVoice={handleOpenVoice}
                onOpenScanner={handleOpenScanner}
                onNavigate={handleNavigate}
              />
            ) : activeView === 'transactions' ? (
              <TransactionsView
                key={refreshKey}
                user={user}
                onOpenQuickAdd={(type) => handleOpenQuickAdd(type || 'expense')}
                onOpenScanner={handleOpenScanner}
              />
            ) : activeView === 'budgets' ? (
              <BudgetsView user={user} />
            ) : activeView === 'semester' ? (
              <SemesterPlannerView user={user} />
            ) : activeView === 'goals' ? (
              <SavingsGoalsView user={user} />
            ) : activeView === 'family' ? (
              <FamilySharingView
                user={user}
                onDataChanged={() => setRefreshKey((k) => k + 1)}
              />
            ) : activeView === 'camscanner' ? (
              <CamScannerView
                user={user}
                onConvertToTransaction={handleConvertToTransactionFromScanner}
              />
            ) : activeView === 'sms' ? (
              <SmsSyncView
                user={user}
                onRefreshUserData={() => setRefreshKey((k) => k + 1)}
              />
            ) : activeView === 'coach' ? (
              <AiCoachView user={user} />
            ) : activeView === 'bills' ? (
              <BillsRemindersView user={user} />
            ) : activeView === 'reports' ? (
              <ReportsView user={user} />
            ) : activeView === 'subscriptions' ? (
              <SubscriptionsView
                user={user}
                onPlanUpdated={(newPlan) => setUser({ ...user, plan: newPlan })}
              />
            ) : activeView === 'admin' ? (
              <AdminView user={user} />
            ) : activeView === 'settings' ? (
              <SettingsView
                user={user}
                onUserUpdated={(u) => setUser(u)}
                onLogout={handleLogout}
              />
            ) : null}
          </main>
        </div>

        {/* Global Modals */}
        <AuthModal
          isOpen={authModalOpen}
          onClose={() => setAuthModalOpen(false)}
          onSuccess={handleAuthSuccess}
          initialMode={authModalMode}
        />

        <QuickAddModal
          isOpen={quickAddModalOpen}
          onClose={() => setQuickAddModalOpen(false)}
          onSuccess={handleTransactionCreated}
          initialType={quickAddType}
          currency={user?.currency || 'PKR'}
          prefill={quickAddPrefill}
        />

        <VoiceExpenseModal
          isOpen={voiceModalOpen}
          onClose={() => setVoiceModalOpen(false)}
          onSuccess={handleTransactionCreated}
          currency={user?.currency || 'PKR'}
        />
      </div>
    </LanguageProvider>
  );
}
