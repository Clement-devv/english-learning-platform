import StandaloneClassReminder from './pages/teacher-mode/StandaloneClassReminder';
import React, { useState, useEffect, lazy, Suspense } from "react";
import { BrandingProvider } from './context/BrandingContext.jsx';
import { AuthProvider }     from './context/AuthContext.jsx';
import {
  BrowserRouter as Router, Routes, Route, Navigate, useLocation, useParams,
} from "react-router-dom";

// Auth guard — single component for all roles
import ActiveClassBanner  from "./components/ActiveClassBanner";
import AuthGuard          from "./components/AuthGuard";
import { RingProvider }   from "./context/RingContext";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "./lib/queryClient";
import IncomingRingModal  from "./components/ring/IncomingRingModal";
import MissedCallAlert    from "./components/ring/MissedCallAlert";
import MessageAlert       from "./components/chat/MessageAlert";
import SignedOutNotice          from "./components/SignedOutNotice";
import { UploadQueueProvider }  from "./context/UploadQueueContext";
import { teacherModeKey } from './utils/teacherMode';
const TeacherRegistration = lazy(() => import('./pages/teacher-mode/TeacherRegistration'));
const TeacherModeLogin = lazy(() => import('./pages/teacher-mode/TeacherModeLogin'));
const TeacherModeDashboard = lazy(() => import('./pages/teacher-mode/TeacherModeDashboard'));
const TeacherFamilyPage = lazy(() => import('./pages/teacher-mode/TeacherFamilyPage'));
function TeacherEntry() {
  const h = window.location.hostname;
  const main = ['clemify.com', 'www.clemify.com'].includes(h) || (['localhost', '127.0.0.1'].includes(h) && !import.meta.env.VITE_CENTER_SLUG);
  return main ? <TeacherModeLogin /> : <TeacherLogin />;
}

// Prompts/popups that aren't needed for the first paint — they load right after
// the page shows (own <Suspense> below), keeping them out of the main bundle.
// The call/message alerts above stay static: they must be ready instantly.
const PWAInstallPrompt         = lazy(() => import("./components/PWAInstallPrompt"));
const DeviceNotificationPrompt = lazy(() => import("./components/DeviceNotificationPrompt"));
const TermsModal               = lazy(() => import("./components/TermsModal"));
const WelcomeCard              = lazy(() => import("./components/WelcomeCard"));
const RecordingUploadBanner    = lazy(() => import("./components/RecordingUploadBanner"));

// Load each role login only when its route opens.
const AdminLogin = lazy(() => import("./pages/admin/AdminLogin"));
const ParentLogin = lazy(() => import("./pages/parent/ParentLogin"));
const SubAdminLogin = lazy(() => import("./pages/sub-admin/SubAdminLogin"));
const TeacherLogin = lazy(() => import("./pages/teacher/TeacherLogin"));
const StudentLogin = lazy(() => import("./pages/student/StudentLogin"));

// Rarely visited pages — lazy, so ordinary visitors never download them
const SuperAdminLogin          = lazy(() => import("./pages/super-admin/SuperAdminLogin"));
const ParentSetup              = lazy(() => import("./pages/parent/ParentSetup"));
const AdminResetPassword       = lazy(() => import("./pages/admin/AdminResetPassword"));
const EmailChangeVerify        = lazy(() => import("./pages/admin/EmailChangeVerify"));
const EmailChangeCancelConfirm = lazy(() => import("./pages/admin/EmailChangeCancelConfirm"));

// Heavy pages — lazy loaded (each becomes its own JS chunk)
const SuperAdminDashboard = lazy(() => import("./pages/super-admin/SuperAdminDashboard"));
const SuperAdminAcceptInvite = lazy(() => import("./pages/super-admin/AcceptInvitePage"));
const AdminDashboard      = lazy(() => import("./pages/admin/AdminDashboard"));
const SubAdminSetup            = lazy(() => import("./pages/sub-admin/SubAdminSetup"));
const CenterInvitePage         = lazy(() => import("./pages/center-invite/CenterInvitePage"));
const SubAdminDashboard        = lazy(() => import("./pages/sub-admin/SubAdminDashboard"));
const SubAdminForgotPassword   = lazy(() => import("./pages/sub-admin/ForgotPassword"));
const SubAdminResetPassword    = lazy(() => import("./pages/sub-admin/ResetPassword"));
const TeacherDashboard    = lazy(() => import("./pages/teacher/TeacherDashboard"));
const TeacherSetup        = lazy(() => import("./pages/teacher/TeacherSetup"));
const ForgotPassword      = lazy(() => import("./pages/teacher/ForgotPassword"));
const ResetPassword       = lazy(() => import("./pages/teacher/ResetPassword"));
const StudentDashboard    = lazy(() => import("./pages/student/StudentDashboard"));
const StudentSetup        = lazy(() => import("./pages/student/StudentSetup"));
const HomeworkLinkPage    = lazy(() => import("./pages/homework-link/HomeworkLinkPage"));
const QuizLinkPage        = lazy(() => import("./pages/quiz-link/QuizLinkPage"));
const AttendanceCheckPage = lazy(() => import("./pages/attendance-check/AttendanceCheckPage"));
const RecordingLinkPage   = lazy(() => import("./pages/recording-link/RecordingLinkPage"));
const StudentForgotPassword = lazy(() => import("./pages/student/ForgotPassword"));
const StudentResetPassword  = lazy(() => import("./pages/student/ResetPassword"));
const ParentForgotPassword  = lazy(() => import("./pages/parent/ParentForgotPassword"));
const ParentResetPassword   = lazy(() => import("./pages/parent/ParentResetPassword"));
const Classroom           = lazy(() => import("./pages/Classroom"));
const Join                = lazy(() => import("./pages/Join"));
const ParentDashboard     = lazy(() => import("./pages/parent/ParentDashboard"));
const CenterLandingPage   = lazy(() => import("./pages/landing-page/CenterLandingPage"));
const ClemifyHome         = lazy(() => import("./pages/clemify-home/ClemifyHome"));
// Word Squad game — its own chunk; the PixiJS engine loads only when a chapter starts
const WordSquadPage       = lazy(() => import("./pages/games/word-squad/WordSquadPage"));
const GameLinkPage        = lazy(() => import("./pages/games/word-squad/GameLinkPage"));
// A teacher plays their own set before giving it out (no stars, nothing saved)
function WordSquadTestPlay() {
  const { setId } = useParams();
  return <WordSquadPage exitTo={teacherModeKey() ? "/teacher-mode/dashboard?tab=games" : "/teacher/dashboard?tab=games"} testSetId={setId} />;
}

// Full-screen spinner shown while a lazy chunk loads
function PageLoader() {
  return (
    <div style={{
      position: "fixed", inset: 0, display: "flex",
      alignItems: "center", justifyContent: "center",
      background: "#fff", zIndex: 9999,
    }}>
      <div style={{
        width: "40px", height: "40px", borderRadius: "50%",
        border: "4px solid #e5e7eb", borderTopColor: "#6366f1",
        animation: "spin 0.75s linear infinite",
      }} />
      <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
    </div>
  );
}


// Admin, sub-admin and super-admin are desktop-only. index.html sets the viewport on a full
// page load; this covers arriving by in-app navigation (e.g. a landing page → admin login).
const DESKTOP_ONLY = /^\/(admin|sub-admin|super-admin)(\/|$)/;
// …but pages opened from an email link stay phone-friendly (same rule as index.html)
const EMAIL_LINK_PAGE = /^\/(admin|sub-admin)\/(reset-password|email-change|setup)(\/|$)/;
function ViewportGuard() {
  const { pathname } = useLocation();
  useEffect(() => {
    if (DESKTOP_ONLY.test(pathname) && !EMAIL_LINK_PAGE.test(pathname) && window.__vpMobile !== false) window.__applyViewport?.(false);
  }, [pathname]);
  return null;
}

function ImpersonationBanner() {
  const location = useLocation();
  const [info, setInfo]       = useState(null);
  const [timeLeft, setTimeLeft] = useState('');

  useEffect(() => {
    const slug    = sessionStorage.getItem('impersonationCenterSlug');
    const expStr  = sessionStorage.getItem('impersonationExpiresAt');
    const rawInfo = sessionStorage.getItem('adminInfo');
    if (!slug) { setInfo(null); return; }
    try {
      const parsed = JSON.parse(rawInfo || '{}');
      if (parsed.impersonation) setInfo(parsed);
    } catch { setInfo(null); }

    if (!expStr) return;
    const tick = () => {
      const ms = Number(expStr) - Date.now();
      if (ms <= 0) { setTimeLeft('Expired'); return; }
      const m = Math.floor(ms / 60000);
      const s = Math.floor((ms % 60000) / 1000);
      setTimeLeft(`${m}m ${s < 10 ? '0' : ''}${s}s`);
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [location]);

  if (!info) return null;

  const handleExit = () => {
    ['adminToken','adminInfo','impersonationCenterSlug','impersonationExpiresAt']
      .forEach(k => sessionStorage.removeItem(k));
    window.close();
  };

  return (
    <div style={{
      position: 'fixed', top: 0, left: 0, right: 0, zIndex: 9999,
      background: 'linear-gradient(90deg,#7c3aed,#4f46e5)',
      color: '#fff', display: 'flex', alignItems: 'center',
      justifyContent: 'space-between', padding: '8px 20px',
      fontSize: '13px', fontWeight: '600', boxShadow: '0 2px 12px rgba(124,58,237,0.4)',
    }}>
      <span>
        👁️ Viewing <strong>{info.centerName}</strong> as Admin
        {timeLeft && <span style={{ marginLeft: 10, opacity: 0.8, fontWeight: 400 }}>— Session expires in {timeLeft}</span>}
      </span>
      <button
        onClick={handleExit}
        style={{ background: 'rgba(255,255,255,0.18)', border: '1px solid rgba(255,255,255,0.3)', borderRadius: 6, color: '#fff', cursor: 'pointer', padding: '4px 12px', fontWeight: 700, fontSize: 12 }}
      >
        Exit Session ×
      </button>
    </div>
  );
}

// /admin/dashboard was never a page (the dashboard is /admin), but notifications and
// emails link there — send them on to /admin, keeping ?tab=…
function AdminDashboardRedirect() {
  const { search } = useLocation();
  return <Navigate to={`/admin${search}`} replace />;
}

// On center subdomains (school.clemify.com) or custom domains show the center landing page.
// On clemify.com / localhost (main domain) show the Clemify company home page.
// Dev override: set VITE_CENTER_SLUG=your-slug in .env.local to preview the landing page at /
function HomeRoute() {
  const h = window.location.hostname;
  const devSlug = import.meta.env.DEV ? (import.meta.env.VITE_CENTER_SLUG || null) : null;
  const isCenter =
    !!devSlug ||
    h.endsWith('.clemify.com') ||
    (!h.includes('clemify.com') && h !== 'localhost' && h !== '127.0.0.1');
  return isCenter ? <CenterLandingPage /> : <ClemifyHome />;
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
    <AuthProvider>
    <BrandingProvider>
      <Router>
      <UploadQueueProvider>
      <RingProvider>
      <div className="min-h-screen">
        <ViewportGuard />
        <ImpersonationBanner />
        <ActiveClassBanner />
        <IncomingRingModal />
        <StandaloneClassReminder />
        <MissedCallAlert />
        <MessageAlert />
        <SignedOutNotice />
        <Suspense fallback={null}>
          <PWAInstallPrompt />
          <TermsModal />
          <WelcomeCard />
          <RecordingUploadBanner />
          <DeviceNotificationPrompt />
        </Suspense>
        <Suspense fallback={<PageLoader />}>
          <Routes>
            <Route path="/" element={<HomeRoute />} />

            <Route path="/super-admin/login"     element={<SuperAdminLogin />} />
            <Route path="/super-admin/dashboard" element={<AuthGuard role="super-admin"><SuperAdminDashboard /></AuthGuard>} />
            {/* Invite link for a new super admin (no login) — server/routes/superAdminTeamRoutes.js */}
            <Route path="/super-admin/accept-invite/:token" element={<SuperAdminAcceptInvite />} />
            <Route path="/super-admin/reset-password/:token" element={<SuperAdminAcceptInvite mode="reset" />} />

            <Route path="/admin/login"                          element={<AdminLogin />} />
            <Route path="/admin/reset-password/:token"         element={<AdminResetPassword />} />
            <Route path="/admin/email-change/verify/:token"    element={<EmailChangeVerify />} />
            <Route path="/admin/email-change/cancel/:token"    element={<EmailChangeCancelConfirm />} />
            <Route path="/admin" element={<AuthGuard role="admin"><AdminDashboard /></AuthGuard>} />
            {/* Old links (emails already sent, notifications) point here — keep their ?tab= */}
            <Route path="/admin/dashboard" element={<AdminDashboardRedirect />} />

            <Route path="/sub-admin/login"                  element={<SubAdminLogin />} />
            <Route path="/sub-admin/forgot-password"        element={<SubAdminForgotPassword />} />
            <Route path="/sub-admin/reset-password/:token"  element={<SubAdminResetPassword />} />
            <Route path="/sub-admin/setup"                  element={<SubAdminSetup />} />
            <Route path="/center-invite/:token"            element={<CenterInvitePage />} />
            <Route path="/sub-admin/dashboard"              element={<AuthGuard role="sub-admin"><SubAdminDashboard /></AuthGuard>} />

            <Route path="/classroom" element={<AuthGuard role="classroom"><Classroom /></AuthGuard>} />

            <Route path="/teacher-mode/register" element={<TeacherRegistration />} />
            <Route path="/teacher-mode/login" element={<TeacherModeLogin />} />
            <Route path="/teacher-mode/setup/:token" element={<TeacherModeLogin mode="setup" />} />
            <Route path="/teacher-mode/forgot-password" element={<TeacherModeLogin mode="forgot" />} />
            <Route path="/teacher-mode/reset/:token" element={<TeacherModeLogin mode="reset" />} />
            <Route path="/teacher-mode/dashboard" element={<AuthGuard role="teacher"><TeacherModeDashboard /></AuthGuard>} />
            <Route path="/teacher-mode/family/:token" element={<TeacherFamilyPage />} />
            <Route path="/teacher/login"                 element={<TeacherEntry />} />
            <Route path="/teacher/forgot-password"       element={<ForgotPassword />} />
            <Route path="/teacher/reset-password/:token" element={<ResetPassword />} />
            <Route path="/teacher/dashboard"             element={<AuthGuard role="teacher">{teacherModeKey() ? <TeacherModeDashboard /> : <TeacherDashboard />}</AuthGuard>} />
            <Route path="/teacher/setup"                 element={<TeacherSetup />} />

            <Route path="/student/login"                 element={<StudentLogin />} />
            <Route path="/student/forgot-password"       element={<StudentForgotPassword />} />
            <Route path="/student/reset-password/:token" element={<StudentResetPassword />} />
            <Route path="/student/dashboard"             element={<AuthGuard role="student"><StudentDashboard /></AuthGuard>} />
            <Route path="/student/setup"                 element={<StudentSetup />} />
            <Route path="/student/games/word-squad"      element={<AuthGuard role="student"><WordSquadPage /></AuthGuard>} />
            <Route path="/teacher-mode/games/word-squad/test/:setId" element={<AuthGuard role="teacher"><WordSquadTestPlay /></AuthGuard>} />
            <Route path="/teacher/games/word-squad/test/:setId" element={<AuthGuard role="teacher"><WordSquadTestPlay /></AuthGuard>} />
            {/* Dev only: play the demo without logging in (stripped from production builds) */}
            {import.meta.env.DEV && <Route path="/dev/word-squad" element={<WordSquadPage exitTo="/" demo />} />}

            <Route path="/parent/login"              element={<ParentLogin />} />
            <Route path="/parent/forgot-password"    element={<ParentForgotPassword />} />
            <Route path="/parent/reset-password/:token" element={<ParentResetPassword />} />
            <Route path="/parent/setup/:token"      element={<ParentSetup />} />
            <Route path="/parent/dashboard"         element={<AuthGuard role="parent"><ParentDashboard /></AuthGuard>} />

            <Route path="/join" element={<Join />} />
            {/* Public homework share link (managed students — no login) */}
            <Route path="/hw/:token" element={<HomeworkLinkPage />} />
            <Route path="/q/:token" element={<QuizLinkPage />} />
            <Route path="/g/:token" element={<GameLinkPage />} />
            <Route path="/ac/:token" element={<AttendanceCheckPage />} />
            {/* Class video for a managed student's family (no login) */}
            <Route path="/rv/:token" element={<RecordingLinkPage />} />

            <Route path="*" element={<Navigate to="/admin/login" replace />} />
          </Routes>
        </Suspense>
      </div>
      </RingProvider>
      </UploadQueueProvider>
    </Router>
    </BrandingProvider>
    </AuthProvider>
    </QueryClientProvider>
  );
}

export default App;
