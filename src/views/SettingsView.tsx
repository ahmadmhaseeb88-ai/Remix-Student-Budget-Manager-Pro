import React, { useState, useEffect } from 'react';
import { User, PrivacySummary } from '../types';
import { api } from '../services/api';
import {
  Settings,
  ShieldCheck,
  Lock,
  Download,
  Trash2,
  Check,
  LogOut,
  Clock,
  Database,
  AlertTriangle,
  Mail,
} from 'lucide-react';

interface SettingsViewProps {
  user: User;
  onUserUpdated: (u: User) => void;
  onLogout: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  user,
  onUserUpdated,
  onLogout,
}) => {
  // Profile form
  const [name, setName] = useState(user.name);
  const [university, setUniversity] = useState(user.university);
  const [semester, setSemester] = useState(user.semester);
  const [currency, setCurrency] = useState(user.currency || 'PKR');
  const [monthlyBudget, setMonthlyBudget] = useState(String(user.monthly_budget));
  const [studentId, setStudentId] = useState(user.student_id || '');
  const [financialGoals, setFinancialGoals] = useState(user.financial_goals || '');
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileSuccess, setProfileSuccess] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);

  // Privacy & Session Center
  const [privacy, setPrivacy] = useState<PrivacySummary | null>(null);
  const [privacyLoading, setPrivacyLoading] = useState(true);
  const [loggingOutAll, setLoggingOutAll] = useState(false);

  // Password form
  const isGoogleOnly = user.auth_provider === 'google';
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordLoading, setPasswordLoading] = useState(false);
  const [passwordSuccess, setPasswordSuccess] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  // Export status
  const [exportStatus, setExportStatus] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Account deletion (inline 2-step confirmation)
  const [deleteConfirmInput, setDeleteConfirmInput] = useState('');
  const [deleteStepConfirm, setDeleteStepConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    setName(user.name);
    setUniversity(user.university);
    setSemester(user.semester);
    setCurrency(user.currency || 'PKR');
    setMonthlyBudget(String(user.monthly_budget));
    setStudentId(user.student_id || '');
    setFinancialGoals(user.financial_goals || '');
  }, [user]);

  useEffect(() => {
    let cancelled = false;
    setPrivacyLoading(true);
    api
      .getPrivacyOverview()
      .then((res) => {
        if (!cancelled) setPrivacy(res);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setPrivacyLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [user.id]);

  const handleUpdateProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setProfileLoading(true);
    setProfileSuccess(null);
    setProfileError(null);

    try {
      const res = await api.updateProfile({
        name,
        university,
        semester,
        currency,
        monthly_budget: parseFloat(monthlyBudget) || 30000,
        student_id: studentId,
        financial_goals: financialGoals,
      });
      onUserUpdated(res.user);
      setProfileSuccess(res.message);
      setTimeout(() => setProfileSuccess(null), 3500);
    } catch (err: any) {
      setProfileError(err.message || 'Failed to update profile');
    } finally {
      setProfileLoading(false);
    }
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordLoading(true);
    setPasswordSuccess(null);
    setPasswordError(null);

    if (newPassword.length < 8) {
      setPasswordError('New password must be at least 8 characters long.');
      setPasswordLoading(false);
      return;
    }

    if (newPassword !== confirmPassword) {
      setPasswordError('New passwords do not match.');
      setPasswordLoading(false);
      return;
    }

    try {
      const res = await api.changePassword({
        current_password: isGoogleOnly ? undefined : currentPassword,
        new_password: newPassword,
        confirm_password: confirmPassword,
      });
      if (res.user) {
        onUserUpdated(res.user);
      }
      setPasswordSuccess(res.message);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setTimeout(() => setPasswordSuccess(null), 4000);
    } catch (err: any) {
      setPasswordError(err.message || 'Failed to update password');
    } finally {
      setPasswordLoading(false);
    }
  };

  const handleLogoutAll = async () => {
    setLoggingOutAll(true);
    try {
      await api.logoutAllDevices();
    } finally {
      onLogout();
    }
  };

  const handleExportDataBackup = async () => {
    setExportStatus(null);
    try {
      const [summary, tx, budgets, goals] = await Promise.all([
        api.getDashboardSummary(),
        api.getTransactions({ limit: 1000 }),
        api.getBudgets(),
        api.getGoals(),
      ]);

      const backup = {
        user,
        summary,
        transactions: tx.data,
        budgets: budgets.data,
        goals: goals.data,
        exported_at: new Date().toISOString(),
      };

      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `paisatrack_private_backup_${new Date().toISOString().split('T')[0]}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setExportStatus({ type: 'success', text: 'Your personal archive has been exported.' });
    } catch (err: any) {
      setExportStatus({ type: 'error', text: 'Backup export failed: ' + err.message });
    }
  };

  const handleDeleteAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    setDeleteError(null);

    if (!deleteConfirmInput.trim()) {
      setDeleteError(
        isGoogleOnly
          ? 'Enter your exact Gmail address to continue.'
          : 'Enter your current password to continue.'
      );
      return;
    }

    if (!deleteStepConfirm) {
      setDeleteStepConfirm(true);
      return;
    }

    setDeleting(true);
    try {
      await api.deleteAccount(
        isGoogleOnly
          ? { confirm_email: deleteConfirmInput.trim() }
          : { password: deleteConfirmInput }
      );
      onLogout();
    } catch (err: any) {
      setDeleteError(err.message || 'Failed to delete account');
      setDeleting(false);
      setDeleteStepConfirm(false);
    }
  };

  const sessionExpiryLabel = privacy?.session?.expiresAt || user.sessionExpiresAt;

  return (
    <div className="space-y-6 max-w-4xl pb-12">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Settings className="w-6 h-6 text-indigo-600" />
            <h1 className="text-xl sm:text-2xl font-extrabold text-slate-900 tracking-tight">
              Account, Security &amp; Privacy Center
            </h1>
          </div>
          <p className="text-xs sm:text-sm text-slate-500 mt-0.5">
            Manage your verified Gmail identity, isolated private vault, active sessions, and account preferences.
          </p>
        </div>

        <button
          type="button"
          onClick={onLogout}
          className="self-start sm:self-auto flex items-center gap-1.5 text-xs font-bold px-3.5 py-2 rounded-xl border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 transition-colors"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Sign Out</span>
        </button>
      </div>

      {/* Verified Identity & Privacy Isolation Card */}
      <div className="p-5 rounded-2xl bg-gradient-to-br from-slate-900 via-indigo-950 to-slate-900 text-white shadow-lg border border-slate-800 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 min-w-0">
            {user.avatar_url ? (
              <img
                src={user.avatar_url}
                alt={user.name}
                referrerPolicy="no-referrer"
                className="w-12 h-12 rounded-2xl object-cover ring-2 ring-emerald-400/50 shrink-0"
              />
            ) : (
              <div className="w-12 h-12 rounded-2xl bg-emerald-500 text-slate-950 font-black text-lg flex items-center justify-center shrink-0">
                {user.name.charAt(0).toUpperCase()}
              </div>
            )}
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-base font-extrabold text-white truncate">{user.name}</h2>
                {user.email_verified && (
                  <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-400/30 flex items-center gap-1">
                    <Check className="w-3 h-3" /> Verified Identity
                  </span>
                )}
              </div>
              <div className="text-xs text-slate-300 flex items-center gap-1.5 mt-0.5 truncate">
                <Mail className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                <span className="truncate">{user.email}</span>
              </div>
              <div className="text-[11px] text-slate-400 font-mono mt-1">
                UID: {user.id} · Auth: {user.auth_provider === 'google' ? 'Google OAuth' : user.auth_provider === 'hybrid' ? 'Google + Password' : 'Email & Password'}
              </div>
            </div>
          </div>

          <div className="flex flex-col sm:items-end gap-2 shrink-0">
            <div className="text-[11px] text-slate-300 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-sky-400" />
              <span>
                Session expires:{' '}
                {sessionExpiryLabel ? new Date(sessionExpiryLabel).toLocaleString() : '24h sliding window'}
              </span>
            </div>
            <button
              type="button"
              onClick={handleLogoutAll}
              disabled={loggingOutAll}
              className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-xs font-bold text-white flex items-center gap-1.5 transition-colors disabled:opacity-50"
            >
              <LogOut className="w-3.5 h-3.5 text-rose-300" />
              <span>{loggingOutAll ? 'Signing Out...' : 'Sign Out All Devices'}</span>
            </button>
          </div>
        </div>

        {/* Live Scoped Isolation Counts */}
        <div className="pt-4 border-t border-white/10">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2 text-xs font-bold text-emerald-300">
              <ShieldCheck className="w-4 h-4" />
              <span>Strict Row-Level Private Data Isolation Active</span>
            </div>
            <span className="text-[11px] text-slate-400">Scoped strictly to {user.id}</span>
          </div>

          {privacyLoading ? (
            <div className="text-xs text-slate-400">Checking isolated vault records...</div>
          ) : privacy ? (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
              <div className="p-2.5 rounded-xl bg-white/5 border border-white/10">
                <span className="text-[10px] text-slate-400 block">Transactions</span>
                <span className="font-black text-white font-mono text-base">{privacy.isolation.transactionsCount}</span>
              </div>
              <div className="p-2.5 rounded-xl bg-white/5 border border-white/10">
                <span className="text-[10px] text-slate-400 block">Budgets &amp; Goals</span>
                <span className="font-black text-white font-mono text-base">
                  {privacy.isolation.budgetsCount + privacy.isolation.goalsCount}
                </span>
              </div>
              <div className="p-2.5 rounded-xl bg-white/5 border border-white/10">
                <span className="text-[10px] text-slate-400 block">Bills &amp; Plans</span>
                <span className="font-black text-white font-mono text-base">
                  {privacy.isolation.billsCount + privacy.isolation.semesterPlansCount}
                </span>
              </div>
              <div className="p-2.5 rounded-xl bg-white/5 border border-white/10">
                <span className="text-[10px] text-slate-400 block">Receipts &amp; SMS Logs</span>
                <span className="font-black text-white font-mono text-base">
                  {privacy.isolation.receiptsCount + privacy.isolation.smsLogsCount}
                </span>
              </div>
            </div>
          ) : null}

          <div className="mt-3 flex items-start gap-2 text-[11px] text-slate-300 bg-white/5 rounded-xl p-2.5 border border-white/10">
            <Database className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
            <span>
              Your ledger, receipts, goals, and personal PII are stored strictly under your User ID. Other users and administrators cannot view, export, modify, or delete your personal financial records.
            </span>
          </div>
        </div>
      </div>

      {/* Profile Form */}
      <div className="p-5 rounded-2xl bg-white border border-slate-200 shadow-xs">
        <h3 className="font-bold text-slate-900 text-sm mb-4">Personal &amp; Business Profile</h3>

        {profileSuccess && (
          <div className="mb-4 p-3 rounded-xl bg-emerald-50 border border-emerald-100 text-emerald-800 text-xs flex items-center gap-2">
            <Check className="w-4 h-4 text-emerald-600" />
            <span>{profileSuccess}</span>
          </div>
        )}

        {profileError && (
          <div className="mb-4 p-3 rounded-xl bg-rose-50 border border-rose-100 text-rose-800 text-xs">
            {profileError}
          </div>
        )}

        <form onSubmit={handleUpdateProfile} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">Full Name</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 text-slate-800"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Primary Email / Gmail (Immutable)
              </label>
              <input
                type="email"
                disabled
                value={user.email}
                className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-slate-500 cursor-not-allowed"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Profession / Business / Organization
              </label>
              <input
                type="text"
                required
                value={university}
                onChange={(e) => setUniversity(e.target.value)}
                placeholder="Software / Business / Freelancer"
                className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 text-slate-800"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Account Category / Role
              </label>
              <input
                type="text"
                required
                value={semester}
                onChange={(e) => setSemester(e.target.value)}
                placeholder="Personal / Freelancer / Corporate"
                className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 text-slate-800"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Account Reference ID
              </label>
              <input
                type="text"
                value={studentId}
                onChange={(e) => setStudentId(e.target.value)}
                placeholder="ACC-8824-PK"
                className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 text-slate-800"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Preferred Currency
              </label>
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
                className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 text-slate-800 font-bold"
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
                Monthly Target Budget ({currency})
              </label>
              <input
                type="number"
                value={monthlyBudget}
                onChange={(e) => setMonthlyBudget(e.target.value)}
                className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 text-slate-800 font-bold"
              />
            </div>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1">
              Financial Goals / Notes
            </label>
            <input
              type="text"
              value={financialGoals}
              onChange={(e) => setFinancialGoals(e.target.value)}
              placeholder="e.g. Save for emergency fund and laptop upgrade"
              className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 text-slate-800"
            />
          </div>

          <button
            type="submit"
            disabled={profileLoading}
            className="text-xs font-bold px-4 py-2.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs"
          >
            {profileLoading ? 'Saving...' : 'Save Profile Changes'}
          </button>
        </form>
      </div>

      {/* Change / Set Password Form */}
      <div className="p-5 rounded-2xl bg-white border border-slate-200 shadow-xs">
        <div className="flex items-center gap-2 mb-1">
          <Lock className="w-4 h-4 text-slate-700" />
          <h3 className="font-bold text-slate-900 text-sm">
            {isGoogleOnly ? 'Add Backup Account Password' : 'Security & Password'}
          </h3>
        </div>
        <p className="text-xs text-slate-500 mb-4">
          {isGoogleOnly
            ? 'Your account currently signs in via Google. Optionally set an 8+ character backup password as well.'
            : 'Updating your password automatically invalidates old sessions on other devices.'}
        </p>

        {passwordSuccess && (
          <div className="mb-4 p-3 rounded-xl bg-emerald-50 border border-emerald-100 text-emerald-800 text-xs flex items-center gap-2">
            <Check className="w-4 h-4 text-emerald-600" />
            <span>{passwordSuccess}</span>
          </div>
        )}

        {passwordError && (
          <div className="mb-4 p-3 rounded-xl bg-rose-50 border border-rose-100 text-rose-800 text-xs">
            {passwordError}
          </div>
        )}

        <form onSubmit={handleChangePassword} className="space-y-4">
          <div className={`grid grid-cols-1 ${isGoogleOnly ? 'sm:grid-cols-2' : 'sm:grid-cols-3'} gap-4`}>
            {!isGoogleOnly && (
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Current Password
                </label>
                <input
                  type="password"
                  required
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 text-slate-800"
                />
              </div>
            )}

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                New Password (Min 8 chars)
              </label>
              <input
                type="password"
                required
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 text-slate-800"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Confirm New Password
              </label>
              <input
                type="password"
                required
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full text-xs px-3 py-2 rounded-xl border border-slate-200 text-slate-800"
              />
            </div>
          </div>

          <button
            type="submit"
            disabled={passwordLoading}
            className="text-xs font-bold px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white shadow-xs"
          >
            {passwordLoading ? 'Updating...' : isGoogleOnly ? 'Set Backup Password' : 'Update Password'}
          </button>
        </form>
      </div>

      {/* Account Data Export & Danger Zone */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Export Data */}
        <div className="p-5 rounded-2xl bg-white border border-slate-200 shadow-xs flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2 mb-2">
              <Download className="w-4 h-4 text-indigo-600" />
              <h3 className="font-bold text-slate-900 text-sm">Download Private Data Archive</h3>
            </div>
            <p className="text-xs text-slate-500 leading-relaxed">
              Export only your own transactions, budgets, plans, and savings goals into a portable JSON backup file.
            </p>
            {exportStatus && (
              <div
                className={`mt-3 p-2.5 rounded-xl text-xs font-medium ${
                  exportStatus.type === 'success'
                    ? 'bg-emerald-50 text-emerald-800 border border-emerald-100'
                    : 'bg-rose-50 text-rose-800 border border-rose-100'
                }`}
              >
                {exportStatus.text}
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={handleExportDataBackup}
            className="mt-4 text-xs font-bold px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 self-start shadow-2xs"
          >
            Export JSON Archive
          </button>
        </div>

        {/* Delete Account */}
        <div className="p-5 rounded-2xl bg-rose-50/50 border border-rose-200 shadow-xs flex flex-col justify-between">
          <div>
            <div className="flex items-center gap-2 mb-2 text-rose-900">
              <Trash2 className="w-4 h-4 text-rose-600" />
              <h3 className="font-bold text-sm">Delete Account &amp; Data</h3>
            </div>
            <p className="text-xs text-rose-700/80 leading-relaxed">
              Permanently purge your account, transactions, bills, SMS logs, and receipts. This action is irreversible.
            </p>

            {deleteError && (
              <div className="mt-2 text-xs text-rose-800 font-semibold">{deleteError}</div>
            )}

            {deleteStepConfirm && (
              <div className="mt-3 p-2.5 rounded-xl bg-rose-100 border border-rose-300 text-rose-900 text-xs flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                <span>
                  Click &quot;Confirm Permanent Deletion&quot; below to erase your account and all private data forever.
                </span>
              </div>
            )}
          </div>

          <form onSubmit={handleDeleteAccount} className="mt-4 space-y-2">
            <div className="flex items-center gap-2">
              <input
                type={isGoogleOnly ? 'email' : 'password'}
                required
                value={deleteConfirmInput}
                onChange={(e) => {
                  setDeleteConfirmInput(e.target.value);
                  setDeleteStepConfirm(false);
                }}
                placeholder={
                  isGoogleOnly
                    ? `Type ${user.email} to confirm`
                    : 'Enter password to confirm'
                }
                className="text-xs px-3 py-2 rounded-xl border border-rose-200 bg-white text-slate-800 flex-1"
              />
              <button
                type="submit"
                disabled={deleting}
                className="text-xs font-bold px-3 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white shrink-0 disabled:opacity-50"
              >
                {deleting
                  ? 'Purging...'
                  : deleteStepConfirm
                  ? 'Confirm Permanent Deletion'
                  : 'Delete Account'}
              </button>
            </div>
            {deleteStepConfirm && (
              <button
                type="button"
                onClick={() => setDeleteStepConfirm(false)}
                className="text-[11px] font-semibold text-slate-600 hover:underline"
              >
                Cancel deletion
              </button>
            )}
          </form>
        </div>
      </div>
    </div>
  );
};
