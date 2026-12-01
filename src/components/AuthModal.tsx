import React, { useState, useEffect, useRef } from 'react';
import { api } from '../services/api';
import { User } from '../types';
import { Logo } from './Logo';
import {
  X,
  ArrowRight,
  ArrowLeft,
  Check,
  Lock,
  Mail,
  User as UserIcon,
  Building2,
  Wallet,
  ShieldCheck,
  KeyRound,
} from 'lucide-react';

interface AuthModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: (user: User, message?: string) => void;
  initialMode?: 'login' | 'register';
}

export const AuthModal: React.FC<AuthModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  initialMode = 'login',
}) => {
  const [mode, setMode] = useState<'login' | 'register' | 'forgot'>(initialMode);
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [googleConfigured, setGoogleConfigured] = useState<boolean | null>(null);
  const [googleCallbackUrl, setGoogleCallbackUrl] = useState<string>('');
  const [error, setError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const popupPollRef = useRef<number | null>(null);

  // Login form starts clean so each user logs into their own private account
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');

  // Forgot / Reset password state
  const [resetStep, setResetStep] = useState<'request' | 'confirm'>('request');
  const [resetCode, setResetCode] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');

  // Register Onboarding Steps (1 to 2 — clean & universal for any new Gmail user)
  const [step, setStep] = useState(1);
  const [formData, setFormData] = useState({
    name: '',
    email: '',
    password: '',
    confirm_password: '',
    university: '',
    currency: 'PKR',
    monthly_budget: '35000',
    financial_goals: '',
  });

  useEffect(() => {
    if (isOpen) {
      setMode(initialMode);
      setStep(1);
      setError(null);
      setSuccessMessage(null);
      setLoginPassword('');
      setResetStep('request');
      setResetCode('');
      setResetNewPassword('');
      setResetConfirmPassword('');
      api
        .googleStatus()
        .then((res) => {
          setGoogleConfigured(res.configured);
          setGoogleCallbackUrl(res.callbackUrl);
        })
        .catch(() => {
          setGoogleConfigured(null);
        });
    }
    return () => {
      if (popupPollRef.current) {
        window.clearInterval(popupPollRef.current);
        popupPollRef.current = null;
      }
    };
  }, [isOpen, initialMode]);

  useEffect(() => {
    if (!isOpen) return;

    const handleOAuthMessage = async (event: MessageEvent) => {
      const origin = event.origin || '';
      const isTrustedOrigin =
        origin === window.location.origin ||
        origin.endsWith('.run.app') ||
        origin.endsWith('.vercel.app') ||
        origin.startsWith('http://localhost') ||
        origin.startsWith('http://127.0.0.1');

      if (!isTrustedOrigin) return;
      const payload = event.data;
      if (!payload || typeof payload !== 'object') return;

      if (payload.type === 'GOOGLE_OAUTH_SUCCESS' && typeof payload.code === 'string') {
        if (popupPollRef.current) {
          window.clearInterval(popupPollRef.current);
          popupPollRef.current = null;
        }
        setGoogleLoading(true);
        setError(null);
        try {
          const res = await api.exchangeGoogleCode(payload.code);
          onSuccess(res.user, res.message);
          onClose();
        } catch (err: any) {
          setError(err.message || 'Unable to complete Google sign-in.');
        } finally {
          setGoogleLoading(false);
        }
      } else if (payload.type === 'GOOGLE_OAUTH_ERROR') {
        if (popupPollRef.current) {
          window.clearInterval(popupPollRef.current);
          popupPollRef.current = null;
        }
        setGoogleLoading(false);
        setError(payload.error || 'Google sign-in could not be completed.');
      }
    };

    window.addEventListener('message', handleOAuthMessage);
    return () => window.removeEventListener('message', handleOAuthMessage);
  }, [isOpen, onClose, onSuccess]);

  if (!isOpen) return null;

  const handleGoogleLogin = async () => {
    setError(null);
    setSuccessMessage(null);
    setGoogleLoading(true);

    try {
      const { url, callbackUrl } = await api.getGoogleAuthUrl();
      setGoogleCallbackUrl(callbackUrl);

      const width = 520;
      const height = 640;
      const left = window.screenX + Math.max(0, (window.outerWidth - width) / 2);
      const top = window.screenY + Math.max(0, (window.outerHeight - height) / 2);
      const popup = window.open(
        url,
        'paisatrack_google_oauth',
        `width=${width},height=${height},left=${left},top=${top},popup=yes,resizable=yes,scrollbars=yes`
      );

      if (!popup) {
        setGoogleLoading(false);
        setError('Popup was blocked by your browser. Please allow popups for this site and click Continue with Google again.');
        return;
      }

      if (popupPollRef.current) {
        window.clearInterval(popupPollRef.current);
      }
      popupPollRef.current = window.setInterval(() => {
        if (popup.closed) {
          if (popupPollRef.current) {
            window.clearInterval(popupPollRef.current);
            popupPollRef.current = null;
          }
          setGoogleLoading(false);
        }
      }, 500);
    } catch (err: any) {
      setGoogleLoading(false);
      if (err.code === 'GOOGLE_OAUTH_NOT_CONFIGURED') {
        setError(
          `Google Sign-In is waiting for GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to be configured in server secrets. Authorized callback URL: ${
            googleCallbackUrl || `${window.location.origin}/auth/google/callback`
          }`
        );
      } else {
        setError(err.message || 'Unable to start Google Sign-In.');
      }
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    try {
      const res = await api.login({
        email: loginEmail.trim(),
        password: loginPassword,
      });
      onSuccess(res.user, res.message);
      onClose();
    } catch (err: any) {
      setError(err.message || 'Login failed');
    } finally {
      setLoading(false);
    }
  };

  const handleRegister = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    if (!formData.name.trim() || !formData.email.trim()) {
      setError('Full name and email address are required.');
      setStep(1);
      return;
    }

    if (formData.password.length < 8) {
      setError('Password must be at least 8 characters long.');
      setStep(1);
      return;
    }

    if (formData.password !== formData.confirm_password) {
      setError('Passwords do not match.');
      setStep(1);
      return;
    }

    setLoading(true);

    try {
      const res = await api.register({
        name: formData.name.trim(),
        email: formData.email.trim().toLowerCase(),
        password: formData.password,
        confirm_password: formData.confirm_password,
        university: formData.university.trim() || 'Personal & Business',
        semester: 'Active',
        currency: formData.currency,
        monthly_budget: Number(formData.monthly_budget) || 35000,
        financial_goals: formData.financial_goals.trim() || undefined,
      });
      onSuccess(res.user, res.message);
      onClose();
    } catch (err: any) {
      setError(err.message || 'Registration failed');
    } finally {
      setLoading(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);

    try {
      const res = await api.forgotPassword(loginEmail.trim());
      setSuccessMessage(res.message);
      setResetStep('confirm');
    } catch (err: any) {
      setError(err.message || 'Failed to process password reset');
    } finally {
      setLoading(false);
    }
  };

  const handleResetPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (resetNewPassword.length < 8) {
      setError('New password must be at least 8 characters long.');
      return;
    }
    if (resetNewPassword !== resetConfirmPassword) {
      setError('Passwords do not match.');
      return;
    }

    setLoading(true);
    try {
      const res = await api.resetPassword({
        email: loginEmail.trim(),
        reset_code: resetCode.trim(),
        new_password: resetNewPassword,
        confirm_password: resetConfirmPassword,
      });
      setSuccessMessage(res.message);
      setMode('login');
      setResetStep('request');
    } catch (err: any) {
      setError(err.message || 'Invalid or expired recovery code.');
    } finally {
      setLoading(false);
    }
  };

  const GoogleSignInButton = ({ label }: { label: string }) => (
    <div className="mb-4">
      <button
        type="button"
        onClick={handleGoogleLogin}
        disabled={googleLoading || loading}
        className="w-full flex items-center justify-center gap-2.5 px-4 py-2.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 font-bold text-xs shadow-xs transition-all active:scale-[0.99] disabled:opacity-60"
      >
        <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
          <path
            fill="#4285F4"
            d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
          />
          <path
            fill="#34A853"
            d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
          />
          <path
            fill="#FBBC05"
            d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
          />
          <path
            fill="#EA4335"
            d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
          />
        </svg>
        <span>{googleLoading ? 'Connecting to Google...' : label}</span>
      </button>

      {googleConfigured === false && (
        <p className="mt-1.5 text-[11px] text-amber-700 bg-amber-50 border border-amber-200/70 rounded-lg px-2.5 py-1.5 leading-snug">
          Server Google OAuth client keys are not configured yet. You can still register/sign in with your Gmail &amp; password below.
        </p>
      )}

      <div className="relative my-4">
        <div className="absolute inset-0 flex items-center">
          <span className="w-full border-t border-slate-200" />
        </div>
        <div className="relative flex justify-center text-[10px] uppercase font-bold tracking-wider">
          <span className="bg-white px-2.5 text-slate-400">or use Gmail &amp; password</span>
        </div>
      </div>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-in fade-in duration-150">
      <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full overflow-hidden border border-slate-100 flex flex-col max-h-[92vh]">
        {/* Modal Header */}
        <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-slate-50/60">
          <Logo />
          <button
            onClick={onClose}
            aria-label="Close authentication modal"
            className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Modal Body */}
        <div className="p-6 overflow-y-auto flex-1">
          {/* Privacy Isolation Guarantee Pill */}
          <div className="mb-4 px-3 py-2 rounded-xl bg-emerald-50/80 border border-emerald-200/80 flex items-center gap-2 text-[11px] text-emerald-900 font-medium">
            <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>
              Private Vault: Every user account is isolated to your own verified identity.
            </span>
          </div>

          {error && (
            <div className="mb-4 p-3 rounded-xl bg-rose-50 border border-rose-100 text-rose-700 text-xs font-medium space-y-1.5">
              <div>{error}</div>
              {mode === 'login' && loginEmail.trim() && (
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setFormData((prev) => ({ ...prev, email: loginEmail.trim().toLowerCase() }));
                    setMode('register');
                    setStep(1);
                  }}
                  className="text-[11px] font-bold text-indigo-700 hover:underline block"
                >
                  New user? Create a private account with {loginEmail.trim()} →
                </button>
              )}
            </div>
          )}

          {successMessage && (
            <div className="mb-4 p-3 rounded-xl bg-emerald-50 border border-emerald-100 text-emerald-800 text-xs font-medium">
              {successMessage}
            </div>
          )}

          {/* ================= LOGIN VIEW ================= */}
          {mode === 'login' && (
            <div>
              <div className="mb-4">
                <h2 className="text-xl font-bold text-slate-900">Sign In to PaisaTrack AI</h2>
                <p className="text-xs text-slate-500 mt-1">
                  Access your private cashflow ledger, family sharing hub, and AI financial advisor.
                </p>
              </div>

              <GoogleSignInButton label="Continue with Google (Gmail)" />

              <form onSubmit={handleLogin} className="space-y-3.5">
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">
                    Email / Gmail Address
                  </label>
                  <div className="relative">
                    <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                    <input
                      type="email"
                      required
                      autoComplete="email"
                      value={loginEmail}
                      onChange={(e) => setLoginEmail(e.target.value)}
                      placeholder="yourname@gmail.com"
                      className="w-full text-xs pl-9 pr-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-800"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-semibold text-slate-700">Password</label>
                    <button
                      type="button"
                      onClick={() => {
                        setError(null);
                        setSuccessMessage(null);
                        setResetStep('request');
                        setMode('forgot');
                      }}
                      className="text-[11px] text-indigo-600 hover:underline"
                    >
                      Forgot password?
                    </button>
                  </div>
                  <div className="relative">
                    <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                    <input
                      type="password"
                      required
                      autoComplete="current-password"
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full text-xs pl-9 pr-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-800"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={loading || googleLoading}
                  className="w-full mt-2 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs py-2.5 rounded-lg shadow-sm shadow-indigo-600/20 transition-all flex items-center justify-center gap-1.5 disabled:opacity-60"
                >
                  {loading ? 'Authenticating...' : 'Sign In to Private Dashboard'}
                </button>
              </form>

              <div className="mt-5 text-center text-xs text-slate-500">
                New user?{' '}
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setMode('register');
                    setStep(1);
                  }}
                  className="font-bold text-indigo-600 hover:underline"
                >
                  Create your private account
                </button>
              </div>
            </div>
          )}

          {/* ================= REGISTER & 2-STEP ONBOARDING ================= */}
          {mode === 'register' && (
            <div>
              <div className="mb-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-xl font-bold text-slate-900">Create Private Account</h2>
                  <span className="text-xs font-bold text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded-md">
                    Step {step} of 2
                  </span>
                </div>
                <div className="w-full bg-slate-100 h-1.5 rounded-full mt-2 overflow-hidden">
                  <div
                    className="bg-indigo-600 h-full transition-all duration-300"
                    style={{ width: `${(step / 2) * 100}%` }}
                  />
                </div>
              </div>

              {step === 1 && <GoogleSignInButton label="Sign up with Google (Gmail)" />}

              <form onSubmit={handleRegister}>
                {/* Step 1: Credentials */}
                {step === 1 && (
                  <div className="space-y-3">
                    <p className="text-xs text-slate-500">
                      Step 1: Enter your name, Gmail/email address, and a strong password (min 8 chars).
                    </p>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Full Name *
                      </label>
                      <div className="relative">
                        <UserIcon className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                        <input
                          type="text"
                          required
                          value={formData.name}
                          onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                          placeholder="e.g. Ayesha Malik"
                          className="w-full text-xs pl-9 pr-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-800"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Gmail / Email Address *
                      </label>
                      <div className="relative">
                        <Mail className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                        <input
                          type="email"
                          required
                          autoComplete="email"
                          value={formData.email}
                          onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                          placeholder="yourname@gmail.com"
                          className="w-full text-xs pl-9 pr-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-800"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Password (Min 8 characters) *
                      </label>
                      <div className="relative">
                        <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                        <input
                          type="password"
                          required
                          autoComplete="new-password"
                          value={formData.password}
                          onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                          placeholder="••••••••"
                          className="w-full text-xs pl-9 pr-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-800"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Confirm Password *
                      </label>
                      <div className="relative">
                        <Lock className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                        <input
                          type="password"
                          required
                          autoComplete="new-password"
                          value={formData.confirm_password}
                          onChange={(e) =>
                            setFormData({ ...formData, confirm_password: e.target.value })
                          }
                          placeholder="••••••••"
                          className="w-full text-xs pl-9 pr-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-800"
                        />
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        if (!formData.name.trim() || !formData.email.trim() || !formData.password) {
                          setError('Please enter your name, email address, and password.');
                          return;
                        }
                        if (formData.password.length < 8) {
                          setError('Password must be at least 8 characters long.');
                          return;
                        }
                        if (formData.password !== formData.confirm_password) {
                          setError('Passwords do not match.');
                          return;
                        }
                        setError(null);
                        setStep(2);
                      }}
                      className="w-full mt-2 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs py-2.5 rounded-lg transition-all flex items-center justify-center gap-1.5"
                    >
                      Next: Budget Preferences <ArrowRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                )}

                {/* Step 2: Financial Setup */}
                {step === 2 && (
                  <div className="space-y-3">
                    <p className="text-xs text-slate-500">
                      Step 2: Set your currency and monthly budget target.
                    </p>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Primary Currency
                      </label>
                      <select
                        value={formData.currency}
                        onChange={(e) => setFormData({ ...formData, currency: e.target.value })}
                        className="w-full text-xs px-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-800 font-bold"
                      >
                        <option value="PKR">Pakistani Rupee (PKR - Rs)</option>
                        <option value="USD">US Dollar (USD - $)</option>
                        <option value="EUR">Euro (EUR - €)</option>
                        <option value="GBP">British Pound (GBP - £)</option>
                        <option value="AED">UAE Dirham (AED)</option>
                        <option value="SAR">Saudi Riyal (SAR)</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Monthly Budget Target ({formData.currency})
                      </label>
                      <div className="relative">
                        <Wallet className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                        <input
                          type="number"
                          required
                          value={formData.monthly_budget}
                          onChange={(e) =>
                            setFormData({ ...formData, monthly_budget: e.target.value })
                          }
                          placeholder="35000"
                          className="w-full text-xs pl-9 pr-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-800 font-semibold"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Profession / Organization (Optional)
                      </label>
                      <div className="relative">
                        <Building2 className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                        <input
                          type="text"
                          value={formData.university}
                          onChange={(e) =>
                            setFormData({ ...formData, university: e.target.value })
                          }
                          placeholder="e.g. Freelancer, Business, Household, Student"
                          className="w-full text-xs pl-9 pr-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-800"
                        />
                      </div>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-slate-700 mb-1">
                        Top Savings Goal (Optional)
                      </label>
                      <input
                        type="text"
                        value={formData.financial_goals}
                        onChange={(e) =>
                          setFormData({ ...formData, financial_goals: e.target.value })
                        }
                        placeholder="e.g. Emergency Fund, Home Solar, Laptop Upgrade"
                        className="w-full text-xs px-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-800"
                      />
                    </div>

                    <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs space-y-1 text-slate-600">
                      <div className="font-semibold text-slate-900">Account Summary:</div>
                      <div>Name: {formData.name}</div>
                      <div>Email: {formData.email}</div>
                      <div>
                        Monthly Budget: {formData.currency}{' '}
                        {Number(formData.monthly_budget || 0).toLocaleString()}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 pt-2">
                      <button
                        type="button"
                        onClick={() => setStep(1)}
                        className="w-1/3 border border-slate-200 hover:bg-slate-50 text-slate-700 font-semibold text-xs py-2.5 rounded-lg flex items-center justify-center gap-1"
                      >
                        <ArrowLeft className="w-3.5 h-3.5" /> Back
                      </button>
                      <button
                        type="submit"
                        disabled={loading}
                        className="w-2/3 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs py-2.5 rounded-lg transition-all flex items-center justify-center gap-1.5 shadow-sm shadow-emerald-600/20"
                      >
                        <Check className="w-4 h-4" />
                        {loading ? 'Creating Account...' : 'Complete Registration'}
                      </button>
                    </div>
                  </div>
                )}
              </form>

              <div className="mt-4 text-center text-xs text-slate-500">
                Already have an account?{' '}
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setMode('login');
                  }}
                  className="font-bold text-indigo-600 hover:underline"
                >
                  Sign In instead
                </button>
              </div>
            </div>
          )}

          {/* ================= FORGOT / RESET PASSWORD ================= */}
          {mode === 'forgot' && (
            <div>
              <div className="mb-4">
                <h2 className="text-xl font-bold text-slate-900">Account Password Recovery</h2>
                <p className="text-xs text-slate-500 mt-1">
                  {resetStep === 'request'
                    ? 'Enter your registered email address, or sign in instantly via Google.'
                    : 'Enter your recovery code and choose a new password (min 8 characters).'}
                </p>
              </div>

              {resetStep === 'request' ? (
                <form onSubmit={handleForgotPassword} className="space-y-3.5">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Email / Gmail Address
                    </label>
                    <input
                      type="email"
                      required
                      value={loginEmail}
                      onChange={(e) => setLoginEmail(e.target.value)}
                      placeholder="yourname@gmail.com"
                      className="w-full text-xs px-3 py-2 rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 focus:border-indigo-500 text-slate-800"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-semibold text-xs py-2.5 rounded-lg transition-all"
                  >
                    {loading ? 'Processing...' : 'Request Password Recovery'}
                  </button>

                  <button
                    type="button"
                    onClick={() => setResetStep('confirm')}
                    className="w-full text-[11px] font-semibold text-indigo-600 hover:underline"
                  >
                    Already have a recovery code? Enter it here
                  </button>
                </form>
              ) : (
                <form onSubmit={handleResetPassword} className="space-y-3">
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Email / Gmail Address
                    </label>
                    <input
                      type="email"
                      required
                      value={loginEmail}
                      onChange={(e) => setLoginEmail(e.target.value)}
                      placeholder="yourname@gmail.com"
                      className="w-full text-xs px-3 py-2 rounded-lg border border-slate-200 text-slate-800"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Recovery Code
                    </label>
                    <div className="relative">
                      <KeyRound className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
                      <input
                        type="text"
                        required
                        value={resetCode}
                        onChange={(e) => setResetCode(e.target.value)}
                        placeholder="Paste recovery code"
                        className="w-full text-xs pl-9 pr-3 py-2 rounded-lg border border-slate-200 text-slate-800 font-mono"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      New Password (Min 8 chars)
                    </label>
                    <input
                      type="password"
                      required
                      value={resetNewPassword}
                      onChange={(e) => setResetNewPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full text-xs px-3 py-2 rounded-lg border border-slate-200 text-slate-800"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Confirm New Password
                    </label>
                    <input
                      type="password"
                      required
                      value={resetConfirmPassword}
                      onChange={(e) => setResetConfirmPassword(e.target.value)}
                      placeholder="••••••••"
                      className="w-full text-xs px-3 py-2 rounded-lg border border-slate-200 text-slate-800"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={loading}
                    className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs py-2.5 rounded-lg transition-all"
                  >
                    {loading ? 'Updating Password...' : 'Reset Password'}
                  </button>
                </form>
              )}

              <div className="mt-4 text-center text-xs text-slate-500">
                Remember your password?{' '}
                <button
                  type="button"
                  onClick={() => {
                    setError(null);
                    setSuccessMessage(null);
                    setMode('login');
                  }}
                  className="font-bold text-indigo-600 hover:underline"
                >
                  Back to Sign In
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
