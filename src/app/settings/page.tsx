"use client";

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Navbar } from '@/components/navbar';
import { RouteGuard } from '@/components/route-guard';
import { useAuth } from '@/context/auth-context';
import { useLocale } from '@/context/locale-context';
import {
  getMyProfile,
  updateMyProfile,
  logoutAllDevicesAction,
  updateNotificationPrefsAction,
} from '@/app/actions/profile';
import { deleteAccountAction } from '@/app/actions/account-deletion';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { useToast } from '@/hooks/use-toast';
import {
  Loader2,
  User,
  Lock,
  Globe,
  Bell,
  ShieldAlert,
  Save,
  LogOut,
  Trash2,
} from 'lucide-react';

interface ProfileData {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  role: string;
  enrollmentNumber?: string;
  contactNumber?: string;
  authProvider: 'local' | 'google';
  notificationPrefs: {
    notes: boolean;
    announcements: boolean;
  };
  createdAt: string;
  stats: Record<string, number>;
}

function SettingsContent() {
  const { refreshSession, signOut } = useAuth();
  const { locale, setLocale } = useLocale();
  const { toast } = useToast();
  const router = useRouter();

  const [profileData, setProfileData] = useState<ProfileData | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [loggingOutAll, setLoggingOutAll] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [deletingAccount, setDeletingAccount] = useState(false);

  const [form, setForm] = useState({
    firstName: '',
    lastName: '',
    contactNumber: '',
  });
  const [passwordForm, setPasswordForm] = useState({
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
  });
  const [notifPrefs, setNotifPrefs] = useState({
    notes: true,
    announcements: true,
  });
  const [reauthPassword, setReauthPassword] = useState('');
  const [reauthEmail, setReauthEmail] = useState('');

  const loadProfile = async () => {
    setLoading(true);
    const data = await getMyProfile();
    if (data) {
      setProfileData(data);
      setForm({
        firstName: data.firstName,
        lastName: data.lastName,
        contactNumber: data.contactNumber || '',
      });
      setNotifPrefs(data.notificationPrefs || { notes: true, announcements: true });
    }
    setLoading(false);
  };

  useEffect(() => {
    loadProfile();
  }, []);

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingProfile(true);
    const result = await updateMyProfile({
      firstName: form.firstName.trim(),
      lastName: form.lastName.trim(),
      contactNumber: form.contactNumber.trim(),
      requestId: crypto.randomUUID(),
    });
    if (result.success) {
      toast({ title: 'Profile updated', description: 'Your profile details have been saved.' });
      await loadProfile();
      await refreshSession();
    } else {
      toast({ title: 'Update failed', description: result.error, variant: 'destructive' });
    }
    setSavingProfile(false);
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (passwordForm.newPassword !== passwordForm.confirmPassword) {
      toast({
        title: 'Passwords do not match',
        description: 'New password and confirmation must match.',
        variant: 'destructive',
      });
      return;
    }
    setSavingPassword(true);
    const result = await updateMyProfile({
      firstName: form.firstName.trim(),
      lastName: form.lastName.trim(),
      contactNumber: form.contactNumber.trim(),
      currentPassword: passwordForm.currentPassword,
      newPassword: passwordForm.newPassword,
      requestId: crypto.randomUUID(),
    });
    if (result.success) {
      toast({
        title: 'Password updated',
        description: 'Your password was changed and other sessions were invalidated.',
      });
      setPasswordForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
    } else {
      toast({ title: 'Password update failed', description: result.error, variant: 'destructive' });
    }
    setSavingPassword(false);
  };

  const handleLogoutAllDevices = async () => {
    setLoggingOutAll(true);
    const res = await logoutAllDevicesAction();
    if (res.success) {
      toast({
        title: 'Signed out everywhere',
        description: 'All active sessions have been invalidated.',
      });
      await signOut();
    } else {
      toast({ title: 'Error', description: res.error, variant: 'destructive' });
      setLoggingOutAll(false);
    }
  };

  const handleSaveNotifications = async () => {
    setSavingPrefs(true);
    const res = await updateNotificationPrefsAction({
      notes: notifPrefs.notes,
      announcements: notifPrefs.announcements,
      requestId: crypto.randomUUID(),
    });
    if (res.success) {
      toast({ title: 'Preferences saved', description: 'Notification settings updated.' });
    } else {
      toast({ title: 'Error', description: res.error, variant: 'destructive' });
    }
    setSavingPrefs(false);
  };

  const handleDeleteAccount = async () => {
    if (!profileData) return;
    setDeletingAccount(true);
    const payload =
      profileData.authProvider === 'google'
        ? { confirmEmail: reauthEmail.trim() }
        : { password: reauthPassword };
    const res = await deleteAccountAction(payload);
    if (res.success) {
      toast({ title: 'Account deleted', description: 'Your user account has been removed.' });
      router.replace('/login');
      router.refresh();
    } else {
      toast({ title: 'Deletion failed', description: res.error, variant: 'destructive' });
      setDeletingAccount(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-background">
        <Navbar />
        <div className="flex items-center justify-center h-[calc(100vh-64px)]">
          <Loader2 className="h-8 w-8 animate-spin text-primary" />
        </div>
      </div>
    );
  }

  if (!profileData) {
    return (
      <div className="min-h-screen bg-background">
        <Navbar />
        <div className="container mx-auto px-4 py-12 text-center">
          <p className="text-muted-foreground">Unable to load account settings.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-50/60 pb-16">
      <Navbar />
      <main className="container mx-auto px-4 py-8 max-w-4xl space-y-6">
        <div>
          <h1 className="text-3xl font-headline font-bold text-slate-900">Account Settings</h1>
          <p className="text-muted-foreground">
            Manage your profile, security, language, notifications, and privacy preferences.
          </p>
        </div>

        <Tabs defaultValue="profile" className="space-y-6">
          <TabsList className="grid w-full grid-cols-2 sm:grid-cols-5">
            <TabsTrigger value="profile" className="gap-1.5">
              <User className="h-4 w-4" /> Profile
            </TabsTrigger>
            <TabsTrigger value="security" className="gap-1.5">
              <Lock className="h-4 w-4" /> Security
            </TabsTrigger>
            <TabsTrigger value="language" className="gap-1.5">
              <Globe className="h-4 w-4" /> Language
            </TabsTrigger>
            <TabsTrigger value="notifications" className="gap-1.5">
              <Bell className="h-4 w-4" /> Notifications
            </TabsTrigger>
            <TabsTrigger value="privacy" className="gap-1.5">
              <ShieldAlert className="h-4 w-4" /> Privacy
            </TabsTrigger>
          </TabsList>

          {/* PROFILE TAB */}
          <TabsContent value="profile">
            <Card>
              <CardHeader>
                <CardTitle>Profile Details</CardTitle>
                <CardDescription>
                  Email, role, and enrollment number are managed by your institution and are read-only.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <form onSubmit={handleSaveProfile} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div className="space-y-2">
                      <Label htmlFor="firstName">First Name</Label>
                      <Input
                        id="firstName"
                        value={form.firstName}
                        onChange={(e) => setForm((p) => ({ ...p, firstName: e.target.value }))}
                        required
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="lastName">Last Name</Label>
                      <Input
                        id="lastName"
                        value={form.lastName}
                        onChange={(e) => setForm((p) => ({ ...p, lastName: e.target.value }))}
                        required
                      />
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="contactNumber">Contact Number</Label>
                    <Input
                      id="contactNumber"
                      value={form.contactNumber}
                      onChange={(e) => setForm((p) => ({ ...p, contactNumber: e.target.value }))}
                      placeholder="Optional phone number"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-2 border-t">
                    <div className="space-y-2">
                      <Label htmlFor="email">Email (Read-only)</Label>
                      <Input id="email" value={profileData.email} readOnly disabled />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="role">Role (Read-only)</Label>
                      <Input id="role" value={profileData.role} readOnly disabled />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="enrollment">Enrollment No. (Read-only)</Label>
                      <Input
                        id="enrollment"
                        value={profileData.enrollmentNumber || 'N/A'}
                        readOnly
                        disabled
                      />
                    </div>
                  </div>

                  <Button type="submit" disabled={savingProfile}>
                    {savingProfile ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                    Save Profile
                  </Button>
                </form>
              </CardContent>
            </Card>
          </TabsContent>

          {/* SECURITY TAB */}
          <TabsContent value="security" className="space-y-6">
            {profileData.authProvider === 'google' ? (
              <Card>
                <CardHeader>
                  <CardTitle>Password Management</CardTitle>
                  <CardDescription>
                    Your account uses Google Sign-In. Password changes are managed through your Google account.
                  </CardDescription>
                </CardHeader>
              </Card>
            ) : (
              <Card>
                <CardHeader>
                  <CardTitle>Change Password</CardTitle>
                  <CardDescription>
                    Changing your password will invalidate all existing sessions across devices.
                  </CardDescription>
                </CardHeader>
                <CardContent>
                  <form onSubmit={handleChangePassword} className="space-y-4 max-w-md">
                    <div className="space-y-2">
                      <Label htmlFor="currentPassword">Current Password</Label>
                      <Input
                        id="currentPassword"
                        type="password"
                        value={passwordForm.currentPassword}
                        onChange={(e) =>
                          setPasswordForm((p) => ({ ...p, currentPassword: e.target.value }))
                        }
                        required
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="newPassword">New Password</Label>
                      <Input
                        id="newPassword"
                        type="password"
                        minLength={6}
                        value={passwordForm.newPassword}
                        onChange={(e) =>
                          setPasswordForm((p) => ({ ...p, newPassword: e.target.value }))
                        }
                        required
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="confirmPassword">Confirm New Password</Label>
                      <Input
                        id="confirmPassword"
                        type="password"
                        minLength={6}
                        value={passwordForm.confirmPassword}
                        onChange={(e) =>
                          setPasswordForm((p) => ({ ...p, confirmPassword: e.target.value }))
                        }
                        required
                      />
                    </div>
                    <Button type="submit" disabled={savingPassword}>
                      {savingPassword && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                      Update Password
                    </Button>
                  </form>
                </CardContent>
              </Card>
            )}

            <Card>
              <CardHeader>
                <CardTitle>Active Sessions</CardTitle>
                <CardDescription>
                  Sign out of all browsers and devices immediately by revoking your current session version.
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Button
                  variant="outline"
                  onClick={handleLogoutAllDevices}
                  disabled={loggingOutAll}
                >
                  {loggingOutAll ? (
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  ) : (
                    <LogOut className="mr-2 h-4 w-4" />
                  )}
                  Log Out All Devices
                </Button>
              </CardContent>
            </Card>
          </TabsContent>

          {/* LANGUAGE TAB */}
          <TabsContent value="language">
            <Card>
              <CardHeader>
                <CardTitle>Language &amp; Direction</CardTitle>
                <CardDescription>
                  Choose your preferred interface language. Selecting Urdu switches the layout to right-to-left (RTL).
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-wrap gap-3">
                <Button
                  variant={locale === 'en' ? 'default' : 'outline'}
                  onClick={() => {
                    setLocale('en');
                    toast({ title: 'Language updated', description: 'Interface set to English.' });
                  }}
                >
                  English (LTR)
                </Button>
                <Button
                  variant={locale === 'ur' ? 'default' : 'outline'}
                  onClick={() => {
                    setLocale('ur');
                    toast({ title: 'Language updated', description: 'Interface set to Urdu (RTL).' });
                  }}
                >
                  اردو — Urdu (RTL)
                </Button>
              </CardContent>
            </Card>
          </TabsContent>

          {/* NOTIFICATIONS TAB */}
          <TabsContent value="notifications">
            <Card>
              <CardHeader>
                <CardTitle>Email Notifications</CardTitle>
                <CardDescription>
                  Control optional course material alerts. Quiz, assignment, and security emails are mandatory.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-5">
                <div className="flex items-center justify-between">
                  <div>
                    <Label htmlFor="notif-notes" className="text-base">Course Notes</Label>
                    <p className="text-sm text-muted-foreground">Receive emails when new study notes are posted.</p>
                  </div>
                  <Switch
                    id="notif-notes"
                    checked={notifPrefs.notes}
                    onCheckedChange={(checked) => setNotifPrefs((p) => ({ ...p, notes: checked }))}
                  />
                </div>

                <div className="flex items-center justify-between">
                  <div>
                    <Label htmlFor="notif-announcements" className="text-base">Announcements</Label>
                    <p className="text-sm text-muted-foreground">Receive emails for course announcements.</p>
                  </div>
                  <Switch
                    id="notif-announcements"
                    checked={notifPrefs.announcements}
                    onCheckedChange={(checked) =>
                      setNotifPrefs((p) => ({ ...p, announcements: checked }))
                    }
                  />
                </div>

                <div className="pt-4 border-t space-y-4">
                  <div className="flex items-center justify-between opacity-80">
                    <div>
                      <p className="font-medium text-sm">Quizzes &amp; Assessments</p>
                      <p className="text-xs text-muted-foreground">Mandatory academic notifications.</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge variant="secondary">Mandatory</Badge>
                      <Switch checked disabled />
                    </div>
                  </div>
                  <div className="flex items-center justify-between opacity-80">
                    <div>
                      <p className="font-medium text-sm">Assignments &amp; Deadlines</p>
                      <p className="text-xs text-muted-foreground">Mandatory coursework notifications.</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge variant="secondary">Mandatory</Badge>
                      <Switch checked disabled />
                    </div>
                  </div>
                  <div className="flex items-center justify-between opacity-80">
                    <div>
                      <p className="font-medium text-sm">Security Alerts</p>
                      <p className="text-xs text-muted-foreground">Mandatory account &amp; session alerts.</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge variant="secondary">Mandatory</Badge>
                      <Switch checked disabled />
                    </div>
                  </div>
                </div>

                <Button onClick={handleSaveNotifications} disabled={savingPrefs}>
                  {savingPrefs ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Save className="mr-2 h-4 w-4" />}
                  Save Notification Preferences
                </Button>
              </CardContent>
            </Card>
          </TabsContent>

          {/* PRIVACY TAB */}
          <TabsContent value="privacy">
            <Card className="border-destructive/40">
              <CardHeader>
                <CardTitle className="text-destructive">Delete Account (Right to Erasure)</CardTitle>
                <CardDescription>
                  Permanently delete your user profile and sign out. Re-authentication is required.
                </CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                <div className="rounded-md bg-amber-50 border border-amber-200 p-4 text-sm text-amber-950 space-y-1">
                  <p className="font-semibold">What happens when you delete your account:</p>
                  <p>
                    Your <code>User</code> profile, enrollments, classroom memberships, feedback,
                    assignment submissions, and placement profile/applications (including uploaded resumes
                    and submission files) are <strong>deleted</strong>. Quiz attempts and filed
                    complaints/anti-ragging reports are <strong>anonymised</strong> (unlinked from your
                    identity) and retained for academic integrity and statutory compliance. Shared course
                    materials and security audit logs are retained.
                  </p>
                </div>

                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button variant="destructive">
                      <Trash2 className="mr-2 h-4 w-4" /> Delete My Account
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>Confirm Account Deletion</AlertDialogTitle>
                      <AlertDialogDescription>
                        This action permanently deletes your user account and cannot be undone.
                        Please re-authenticate to continue.
                      </AlertDialogDescription>
                    </AlertDialogHeader>

                    {profileData.authProvider === 'google' ? (
                      <div className="space-y-2 py-2">
                        <Label htmlFor="reauthEmail">Type your email ({profileData.email}) to confirm</Label>
                        <Input
                          id="reauthEmail"
                          type="email"
                          value={reauthEmail}
                          onChange={(e) => setReauthEmail(e.target.value)}
                          placeholder={profileData.email}
                        />
                      </div>
                    ) : (
                      <div className="space-y-2 py-2">
                        <Label htmlFor="reauthPassword">Enter your current password</Label>
                        <Input
                          id="reauthPassword"
                          type="password"
                          value={reauthPassword}
                          onChange={(e) => setReauthPassword(e.target.value)}
                          placeholder="Current password"
                        />
                      </div>
                    )}

                    <AlertDialogFooter>
                      <AlertDialogCancel>Cancel</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={handleDeleteAccount}
                        disabled={deletingAccount}
                        className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
                      >
                        {deletingAccount && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        Permanently Delete
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </main>
    </div>
  );
}

export default function SettingsPage() {
  return (
    <RouteGuard>
      <SettingsContent />
    </RouteGuard>
  );
}

