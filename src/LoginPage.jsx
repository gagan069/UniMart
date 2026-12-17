import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from './context/authContextState.js';
import { useTheme } from './context/themeContextState.js';
import { SEEDED_USERS, findUserByCredentials, findUserByEmail, resetUserPassword, registerNewStudent } from './lib/mockUsers.js';
import { signInWithGoogleOAuth, initializeGoogleId } from './lib/googleAuth.js';
import { authApi } from './api/authApi.js';
import { IS_DEMO_MODE, IS_PUBLIC_SHOWCASE, IS_CLOUD_MODE } from './lib/demoMode.js';
import DemoShowcaseBanner from './components/DemoShowcaseBanner.jsx';
import { useFocusTrap } from './hooks/useFocusTrap.js';
import {
  peekPendingAuthIntent,
  savePendingAuthIntent,
  sanitizeInternalPath,
  clearPendingAuthIntent
} from './lib/pendingAuthIntent.js';
import CampusInfoModal from './components/CampusInfoModal.jsx';
import './LoginPage.css';
import welcomeStudentImg from './assets/welcome_student.jpg';
import welcomeStudentDarkImg from './assets/welcome_student_dark.jpg';
import campusParkImg from './assets/campus_park.jpg';
import campusParkDarkImg from './assets/campus_park_dark.jpg';

export default function LoginPage({
  onGoToDashboard,
  initialMode = 'login',
  initialPage = 1,
  autoOpenModal = false
}) {
  const auth = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const { theme, toggleTheme } = useTheme();
  const isDark = theme === 'dark';
  const currentWelcomeImg = isDark ? welcomeStudentDarkImg : welcomeStudentImg;
  const currentCampusImg = isDark ? campusParkDarkImg : campusParkImg;

  const [infoTopic, setInfoTopic] = useState(null);
  const pendingIntent = peekPendingAuthIntent();
  const searchRedirect = new URLSearchParams(location.search).get('redirect');
  const rawRedirect = location.state?.from || searchRedirect || pendingIntent?.returnTo || '/';
  const redirectTarget = sanitizeInternalPath(rawRedirect, '/');
  const rawReturnFrom = location.state?.returnFrom || pendingIntent?.returnFrom || null;
  const preservedReturnFrom = rawReturnFrom ? sanitizeInternalPath(rawReturnFrom, null) : null;

  useEffect(() => {
    const saveTarget = location.state?.saveReturnIntent;
    if (saveTarget && !peekPendingAuthIntent()) {
      savePendingAuthIntent({ returnTo: saveTarget, returnFrom: preservedReturnFrom });
    }
  }, [location.state?.saveReturnIntent, preservedReturnFrom]);

  const completeAuthRedirect = useCallback(
    (sessionUser) => {
      const safeDest =
        redirectTarget.startsWith('/admin') && sessionUser?.role !== 'admin'
          ? '/'
          : redirectTarget;
      if (navigate) {
        navigate(safeDest, {
          replace: true,
          state: preservedReturnFrom ? { from: preservedReturnFrom } : undefined
        });
      } else if (onGoToDashboard) {
        onGoToDashboard();
      }
    },
    [redirectTarget, preservedReturnFrom, navigate, onGoToDashboard]
  );

  // Page 1 = Welcome Screen (Expansive skater artwork)
  // Page 2 = Campus Gateway (Full campus illustration with Login & Register below)
  const [currentPage, setCurrentPage] = useState(initialPage);

  const effectiveInitialMode = IS_PUBLIC_SHOWCASE ? 'login' : initialMode;

  // Popup Modal states
  const [isModalOpen, setIsModalOpen] = useState(autoOpenModal || effectiveInitialMode === 'register');
  const [modalMode, setModalMode] = useState(effectiveInitialMode); // 'login' | 'register'

  // Form states
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [fullName, setFullName] = useState('');
  const [studentId, setStudentId] = useState('');
  const [fieldErrors, setFieldErrors] = useState({});
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [isLoading, setIsLoading] = useState(false);
  const [isGoogleLoading, setIsGoogleLoading] = useState(false);
  const [alertInfo, setAlertInfo] = useState(null);
  const [guestNotice, setGuestNotice] = useState(false);

  // ── Backend Email Verification & Cloud Profile Completion step state ────────
  const [verifyState, setVerifyState] = useState(null); // null | { email, emailSent, deliveryStatus, message }
  const [verifyOtpInputs, setVerifyOtpInputs] = useState(['', '', '', '', '', '']);
  const [verifyLoading, setVerifyLoading] = useState(false);
  const [verifyResending, setVerifyResending] = useState(false);
  const [verifyCooldown, setVerifyCooldown] = useState(0);
  const [verifyError, setVerifyError] = useState('');
  const [verifySuccess, setVerifySuccess] = useState('');
  const verifyOtpRefs = useRef([]);

  // Cloud Mode student profile completion step (first-time Google Sign-In or interrupted registration)
  const [profileCompletion, setProfileCompletion] = useState(null); // null | { email, message }
  const [profileFullName, setProfileFullName] = useState('');
  const [profileStudentId, setProfileStudentId] = useState('');
  const [profileDepartment, setProfileDepartment] = useState('');
  const [profileLoading, setProfileLoading] = useState(false);
  const [profileError, setProfileError] = useState('');

  const minPasswordLength = IS_DEMO_MODE ? 6 : (auth?.authConfig?.passwordMinLength || 8);
  const isCloudLinkVerification =
    !IS_DEMO_MODE && (IS_CLOUD_MODE || auth?.authConfig?.verificationMode === 'link');
  const isCloudLinkReset =
    !IS_DEMO_MODE && (IS_CLOUD_MODE || auth?.authConfig?.passwordResetMode === 'link');

  useEffect(() => {
    if (verifyCooldown <= 0) return undefined;
    const id = setTimeout(() => setVerifyCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearTimeout(id);
  }, [verifyCooldown]);

  const openVerificationView = (emailAddr, { emailSent = false, deliveryStatus = 'required', message = '' } = {}) => {
    setVerifyState({
      email: (emailAddr || '').trim().toLowerCase(),
      emailSent: Boolean(emailSent),
      deliveryStatus,
      message
    });
    setVerifyOtpInputs(['', '', '', '', '', '']);
    setVerifyError('');
    setVerifySuccess('');
    setVerifyCooldown(emailSent ? 60 : 0);
  };

  // ── Forgot Password flow state ──────────────────────────────────────────────
  // Steps: 'email' → 'otp' → 'reset' → (done, closes modal)
  const [forgotOpen, setForgotOpen] = useState(false);
  const [forgotStep, setForgotStep] = useState('email'); // 'email' | 'otp' | 'reset'
  const [forgotEmail, setForgotEmail] = useState('');
  const [forgotOtp, setForgotOtp] = useState('')           // generated OTP
  const [otpInputs, setOtpInputs] = useState(['', '', '', '', '', '']); // 6 boxes
  const [newPassword, setNewPassword] = useState('');
  const [confirmNewPassword, setConfirmNewPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [forgotLoading, setForgotLoading] = useState(false);
  const [forgotError, setForgotError] = useState('');
  const [forgotSuccess, setForgotSuccess] = useState('');
  const [simulatedOtp, setSimulatedOtp] = useState('');  // shown on screen in demo mode
  const [otpExpiry, setOtpExpiry] = useState(null);     // Date when OTP expires
  const otpInputRefs = useRef([]);
  const authDialogRef = useRef(null);
  const forgotDialogRef = useRef(null);
  // ─────────────────────────────────────────────────────────────────────────────

  useFocusTrap(Boolean(isModalOpen && !forgotOpen), authDialogRef);
  useFocusTrap(Boolean(forgotOpen), forgotDialogRef);

  useEffect(() => {
    document.title = 'Sign In | UNIMART';
    return () => {
      document.title = 'UNIMART | College Campus Marketplace';
    };
  }, []);

  // Lock background scroll when auth or forgot-password modal is open
  useEffect(() => {
    if (!isModalOpen && !forgotOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isModalOpen, forgotOpen]);

  // Escape closes modals; Left/Right arrows glide between welcome/gateway pages
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (forgotOpen) {
        if (e.key === 'Escape') setForgotOpen(false);
        return;
      }
      if (isModalOpen) {
        if (e.key === 'Escape') setIsModalOpen(false);
        return;
      }
      if (e.key === 'ArrowRight' && currentPage === 1) setCurrentPage(2);
      if (e.key === 'ArrowLeft' && currentPage === 2) setCurrentPage(1);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentPage, isModalOpen, forgotOpen]);

  const openAuth = (mode) => {
    setVerifyState(null);
    setProfileCompletion(null);
    setProfileError('');
    setModalMode(IS_PUBLIC_SHOWCASE ? 'login' : mode);
    setAlertInfo(null);
    setFieldErrors({});
    setIsModalOpen(true);
  };

  const openProfileCompletion = ({ email: userEmail = '', name: prefillName = '', message = '' } = {}) => {
    setVerifyState(null);
    setProfileCompletion({
      email: (userEmail || '').trim().toLowerCase(),
      message: message || 'Complete your Chitkara student profile to finish signing in.'
    });
    setProfileFullName(prefillName || '');
    setProfileStudentId('');
    setProfileDepartment('');
    setProfileError('');
  };

  // ── Forgot Password handlers ────────────────────────────────────────────────
  const openForgotPassword = () => {
    if (IS_PUBLIC_SHOWCASE) {
      setAlertInfo({
        type: 'info',
        message: 'Password recovery and OTP emails are disabled in the public demo showcase. Use Student A, Student B, or Admin quick-fill.'
      });
      return;
    }
    setIsModalOpen(false);
    setForgotOpen(true);
    setForgotStep('email');
    setForgotEmail('');
    setForgotOtp('');
    setOtpInputs(['', '', '', '', '', '']);
    setNewPassword('');
    setConfirmNewPassword('');
    setForgotError('');
    setForgotSuccess('');
    setSimulatedOtp('');
    setOtpExpiry(null);
  };

  const closeForgotPassword = () => {
    setForgotOpen(false);
    setForgotStep('email');
    setForgotError('');
    setForgotSuccess('');
    setSimulatedOtp('');
  };

  // Step 1: Verify email and send OTP (backend endpoint or demo simulation)
  const handleForgotEmailSubmit = async (e) => {
    e.preventDefault();
    if (IS_PUBLIC_SHOWCASE) {
      setForgotError('Password recovery is disabled in the public demo showcase.');
      return;
    }
    setForgotError('');
    const trimEmail = forgotEmail.trim().toLowerCase();
    if (!trimEmail) {
      setForgotError('Please enter your registered college email.');
      return;
    }

    if (!IS_DEMO_MODE) {
      if (!/^[a-z0-9][a-z0-9._+-]*@chitkara\.edu\.in$/.test(trimEmail)) {
        setForgotError('Enter a valid Chitkara email address ending in @chitkara.edu.in.');
        return;
      }
      setForgotLoading(true);
      try {
        const res = await auth.forgotPassword({ email: trimEmail });
        if (isCloudLinkReset) {
          setForgotSuccess(
            res?.message ||
              'If an active @chitkara.edu.in account exists for this email, a password reset link has been sent to your inbox.'
          );
          return;
        }
        setOtpInputs(['', '', '', '', '', '']);
        setForgotStep('otp');
      } catch (err) {
        setForgotError(err?.message || 'Unable to process password reset request right now.');
      } finally {
        setForgotLoading(false);
      }
      return;
    }

    const user = findUserByEmail(trimEmail);
    if (!user) {
      setForgotError('No account found with this email. Please check and try again.');
      return;
    }
    setForgotLoading(true);
    try {
      const rand = new Uint32Array(1);
      crypto.getRandomValues(rand);
      const otp = String((rand[0] % 900000) + 100000);
      setForgotOtp(otp);
      setOtpExpiry(new Date(Date.now() + 10 * 60 * 1000)); // 10-min expiry
      setSimulatedOtp(otp); // show on-screen in demo mode
      setForgotStep('otp');
    } catch (err) {
      setForgotError(err.message || 'Failed to send OTP. Please try again.');
    } finally {
      setForgotLoading(false);
    }
  };

  // OTP box input handler (auto-focus next box)
  const handleOtpInput = (index, value) => {
    const digit = value.replace(/\D/g, '').slice(-1);
    setOtpInputs((prev) => {
      const next = [...prev];
      next[index] = digit;
      return next;
    });
    if (digit && index < 5) {
      otpInputRefs.current[index + 1]?.focus();
    }
  };

  const handleOtpKeyDown = (index, e) => {
    if (e.key === 'Backspace' && !otpInputs[index] && index > 0) {
      otpInputRefs.current[index - 1]?.focus();
    }
  };

  const handleOtpPaste = (e) => {
    e.preventDefault();
    const paste = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    const next = [...otpInputs];
    paste.split('').forEach((d, i) => { next[i] = d; });
    setOtpInputs(next);
    const nextFocus = Math.min(paste.length, 5);
    otpInputRefs.current[nextFocus]?.focus();
  };

  // Step 2: Verify OTP
  const handleOtpSubmit = (e) => {
    e.preventDefault();
    setForgotError('');
    const entered = otpInputs.join('');
    if (entered.length < 6) {
      setForgotError('Please enter the complete 6-digit OTP.');
      return;
    }
    if (!IS_DEMO_MODE) {
      setForgotStep('reset');
      return;
    }
    if (otpExpiry && new Date() > otpExpiry) {
      setForgotError('OTP has expired. Please go back and request a new one.');
      return;
    }
    if (entered !== forgotOtp) {
      setForgotError('Incorrect OTP. Please check and try again.');
      return;
    }
    setForgotStep('reset');
  };

  // Step 3: Set new password
  const handleResetPasswordSubmit = async (e) => {
    e.preventDefault();
    setForgotError('');
    if (!newPassword) { setForgotError('Please enter a new password.'); return; }
    if (newPassword.trim().length < minPasswordLength) {
      setForgotError(`Password must contain at least ${minPasswordLength} non-space characters.`);
      return;
    }
    if (newPassword !== confirmNewPassword) { setForgotError('Passwords do not match.'); return; }

    if (!IS_DEMO_MODE) {
      setForgotLoading(true);
      try {
        await auth.resetPassword({
          email: forgotEmail.trim().toLowerCase(),
          otp: otpInputs.join(''),
          newPassword
        });
        setForgotSuccess('Password reset successful! You can now sign in with your new password.');
        setTimeout(() => {
          closeForgotPassword();
          openAuth('login');
        }, 1600);
      } catch (err) {
        setForgotError(err?.message || 'Unable to reset password.');
        if (err?.code === 'INVALID_OTP' || err?.code === 'CHALLENGE_EXPIRED' || err?.code === 'CHALLENGE_NOT_FOUND') {
          setForgotStep('otp');
        }
      } finally {
        setForgotLoading(false);
      }
      return;
    }

    setForgotLoading(true);
    setTimeout(() => {
      resetUserPassword(forgotEmail.trim().toLowerCase(), newPassword);
      setForgotLoading(false);
      setForgotSuccess('Password reset successful! You can now sign in with your new password.');
      setTimeout(() => {
        closeForgotPassword();
        openAuth('login');
      }, 2000);
    }, 600);
  };

  const handleVerifyOtpInput = (index, value) => {
    const digit = value.replace(/\D/g, '').slice(-1);
    setVerifyOtpInputs((prev) => {
      const next = [...prev];
      next[index] = digit;
      return next;
    });
    setVerifyError('');
    if (digit && index < 5) {
      verifyOtpRefs.current[index + 1]?.focus();
    }
  };

  const handleVerifyOtpKeyDown = (index, e) => {
    if (e.key === 'Backspace' && !verifyOtpInputs[index] && index > 0) {
      verifyOtpRefs.current[index - 1]?.focus();
    }
  };

  const handleVerifyOtpPaste = (e) => {
    e.preventDefault();
    const paste = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    const next = [...verifyOtpInputs];
    paste.split('').forEach((d, i) => { next[i] = d; });
    setVerifyOtpInputs(next);
    const nextFocus = Math.min(paste.length, 5);
    verifyOtpRefs.current[nextFocus]?.focus();
  };

  const handleVerifyEmailSubmit = async (e) => {
    e.preventDefault();
    if (!verifyState?.email) return;
    setVerifyError('');

    if (isCloudLinkVerification) {
      setVerifyLoading(true);
      try {
        const res = await auth.checkVerificationAndLogin({ rememberMe });
        setVerifySuccess('Email verified! Redirecting to UniMart...');
        setTimeout(() => {
          completeAuthRedirect(res.data);
        }, 450);
      } catch (err) {
        if (err?.code === 'PROFILE_INCOMPLETE') {
          openProfileCompletion({
            email: err?.details?.prefill?.email || verifyState.email,
            name: err?.details?.prefill?.name || '',
            message: err.message
          });
          return;
        }
        setVerifyError(err?.message || 'Your email is not verified yet. Click the link in your inbox and try again.');
      } finally {
        setVerifyLoading(false);
      }
      return;
    }

    const code = verifyOtpInputs.join('');
    if (code.length < 6) {
      setVerifyError('Please enter the 6-digit verification code.');
      return;
    }
    setVerifyLoading(true);
    try {
      const res = await auth.verifyEmail({
        email: verifyState.email,
        otp: code,
        rememberMe
      });
      if (res?.alreadyVerified) {
        setVerifySuccess(res.message || 'Email already verified. Please sign in.');
        setTimeout(() => {
          setVerifyState(null);
          setModalMode('login');
          setAlertInfo({ type: 'success', message: 'Email verified. Sign in with your password.' });
        }, 900);
        return;
      }
      setVerifySuccess('Email verified! Redirecting to UniMart...');
      setTimeout(() => {
        completeAuthRedirect(res.data);
      }, 500);
    } catch (err) {
      setVerifyError(err?.message || 'Unable to verify email code.');
    } finally {
      setVerifyLoading(false);
    }
  };

  const handleCompleteProfileSubmit = async (e) => {
    e.preventDefault();
    setProfileError('');
    const trimmedName = profileFullName.trim();
    const lowerName = trimmedName.toLowerCase();
    const trimmedStudentId = profileStudentId.trim();

    if (trimmedName.length < 2 || trimmedName.length > 60) {
      setProfileError('Full Name must be between 2 and 60 characters.');
      return;
    }
    if (lowerName === 'admin' || lowerName === 'campus admin' || lowerName === 'administrator') {
      setProfileError('This display name is reserved for campus administrators.');
      return;
    }
    if (!/^\d{4,15}$/.test(trimmedStudentId)) {
      setProfileError('Student ID must be 4 to 15 digits (numbers only).');
      return;
    }

    setProfileLoading(true);
    try {
      const outcome = await auth.completeProfile({
        name: trimmedName,
        student_id: trimmedStudentId,
        department: profileDepartment.trim() || null,
        rememberMe
      });
      if (outcome?.sessionCreated && outcome?.data) {
        setProfileCompletion(null);
        completeAuthRedirect(outcome.data);
        return;
      }
      setProfileCompletion(null);
      openVerificationView(outcome?.data?.email || profileCompletion?.email || email, {
        emailSent: false,
        deliveryStatus: 'required',
        message: outcome?.message || 'Profile saved. Verify your email via the link in your inbox before signing in.'
      });
    } catch (err) {
      setProfileError(err?.message || 'Unable to save student profile. Check your Student ID and try again.');
    } finally {
      setProfileLoading(false);
    }
  };

  const handleResendVerification = async () => {
    if (!verifyState?.email || verifyResending || verifyCooldown > 0) return;
    setVerifyError('');
    setVerifyResending(true);
    try {
      const res = await auth.resendVerification({ email: verifyState.email, password });
      if (res?.alreadyVerified) {
        setVerifySuccess(res.message);
        return;
      }
      setVerifyState((prev) =>
        prev
          ? {
              ...prev,
              emailSent: true,
              deliveryStatus: 'sent',
              message: res?.message || `Verification ${isCloudLinkVerification ? 'link' : 'code'} sent to ${prev.email}.`
            }
          : prev
      );
      setVerifyCooldown(60);
    } catch (err) {
      if (err?.retryAfterSeconds) {
        setVerifyCooldown(err.retryAfterSeconds);
      }
      setVerifyError(err?.message || `Unable to resend verification ${isCloudLinkVerification ? 'link' : 'code'}.`);
    } finally {
      setVerifyResending(false);
    }
  };
  // ─────────────────────────────────────────────────────────────────────────────

  const handleDemoFill = (userType = 'student_a') => {
    let target = SEEDED_USERS[1];
    if (userType === 'student_b') target = SEEDED_USERS[2];
    if (userType === 'admin') target = SEEDED_USERS[0];

    setEmail(target.email);
    setPassword(target.password);
    setFieldErrors({});
    setAlertInfo({
      type: 'info',
      message: `Populated ${target.name} (${target.role.toUpperCase()}) credentials. Click "Sign In" below.`
    });
  };

  const validateRegister = () => {
    const errs = {};
    const trimmedName = fullName.trim();
    const lowerName = trimmedName.toLowerCase();
    if (!trimmedName) {
      errs.fullName = 'Full Name is required.';
    } else if (trimmedName.length < 2 || trimmedName.length > 60) {
      errs.fullName = 'Full Name must be between 2 and 60 characters.';
    } else if (lowerName === 'admin' || lowerName === 'campus admin' || lowerName === 'administrator') {
      errs.fullName = 'This display name is reserved for campus administrators.';
    }

    const trimmedStudentId = studentId.trim();
    if (!trimmedStudentId) {
      errs.studentId = 'Student ID is required.';
    } else if (!/^\d{4,15}$/.test(trimmedStudentId)) {
      errs.studentId = 'Student ID must be 4 to 15 digits (numbers only).';
    }

    const trimmedEmail = email.trim().toLowerCase();
    if (!trimmedEmail) {
      errs.email = 'College email is required.';
    } else if (!/^[a-z0-9][a-z0-9._-]*@chitkara\.edu\.in$/.test(trimmedEmail)) {
      errs.email = 'Enter a valid Chitkara email (e.g. name@chitkara.edu.in).';
    }

    if (!password) {
      errs.password = 'Password is required.';
    } else if (password.trim().length < minPasswordLength) {
      errs.password = `Password must have at least ${minPasswordLength} non-space characters.`;
    }

    if (!confirmPassword) {
      errs.confirmPassword = 'Confirm Password is required.';
    } else if (confirmPassword !== password) {
      errs.confirmPassword = 'Passwords do not match.';
    }

    setFieldErrors(errs);
    return Object.keys(errs).length === 0;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setAlertInfo(null);

    if (modalMode === 'register') {
      if (IS_PUBLIC_SHOWCASE) {
        setModalMode('login');
        setAlertInfo({
          type: 'info',
          message: 'Account registration is disabled in the public demo showcase. Choose Student A, Student B, or Admin quick-fill below.'
        });
        return;
      }
      const isValid = validateRegister();
      if (!isValid) return;

      setIsLoading(true);
      try {
        if (!IS_DEMO_MODE) {
          const outcome = await auth.register(
            {
              name: fullName.trim(),
              email: email.trim().toLowerCase(),
              student_id: studentId.trim(),
              password
            },
            { remember: rememberMe }
          );
          openVerificationView(email.trim().toLowerCase(), {
            emailSent: Boolean(outcome?.verificationEmailSent),
            deliveryStatus: outcome?.deliveryStatus || 'unknown',
            message: outcome?.message
          });
          return;
        }

        let registeredUser;
        if (auth?.register) {
          registeredUser = await auth.register(
            {
              name: fullName.trim(),
              email: email.trim().toLowerCase(),
              student_id: studentId.trim(),
              password
            },
            { remember: rememberMe }
          );
        } else {
          const fallbackStudent = registerNewStudent({
            name: fullName,
            email,
            studentId,
            password
          });
          const { password: _p, ...safeStudent } = fallbackStudent;
          registeredUser = safeStudent;
          if (auth?.login) await auth.login(safeStudent);
        }

        if (!findUserByEmail(email)) {
          registerNewStudent({
            id: registeredUser?.id,
            name: registeredUser?.name || fullName,
            email: registeredUser?.email || email,
            studentId: registeredUser?.student_id || studentId,
            password
          });
        }

        setAlertInfo({
          type: 'success',
          message: `Registration successful! Welcome, ${registeredUser?.name || fullName.trim()}. Redirecting...`
        });
        setTimeout(() => {
          completeAuthRedirect(registeredUser);
        }, 550);
      } catch (err) {
        setAlertInfo({
          type: 'danger',
          message: err?.message || 'Unable to register with these details.'
        });
      } finally {
        setIsLoading(false);
      }
      return;
    }

    // Login mode
    const trimmedEmail = email.trim().toLowerCase();
    if (IS_PUBLIC_SHOWCASE && !SEEDED_USERS.some((u) => u.email.toLowerCase() === trimmedEmail)) {
      setAlertInfo({
        type: 'info',
        message: 'Public showcase only allows Student A, Student B, or Admin demo accounts. Select one above.'
      });
      return;
    }
    if (!trimmedEmail || !password) {
      setAlertInfo({
        type: 'danger',
        message: 'Please enter both your college email and password.'
      });
      return;
    }

    setIsLoading(true);
    try {
      if (!IS_DEMO_MODE) {
        const sessionUser = await auth.login({ email: trimmedEmail, password }, { remember: rememberMe });
        setAlertInfo({
          type: 'success',
          message: `Welcome back, ${sessionUser.name} (${sessionUser.role.toUpperCase()})! Redirecting...`
        });
        setTimeout(() => {
          completeAuthRedirect(sessionUser);
        }, 450);
        return;
      }

      let sessionUser = null;
      if (auth?.login) {
        try {
          sessionUser = await auth.login({ email: trimmedEmail, password }, { remember: rememberMe });
        } catch {
          const mockMatched = findUserByCredentials(trimmedEmail, password);
          if (mockMatched) {
            const { password: _p, password_hash: _ph, ...safeMatched } = mockMatched;
            sessionUser = await auth.login(safeMatched, { remember: rememberMe });
          }
        }
      } else {
        const mockMatched = findUserByCredentials(trimmedEmail, password);
        if (mockMatched) {
          const { password: _p, password_hash: _ph, ...safeMatched } = mockMatched;
          sessionUser = safeMatched;
        }
      }

      if (!sessionUser) {
        setAlertInfo({
          type: 'danger',
          message: 'Invalid email or password. Use your registered @chitkara.edu.in credentials or a demo account.'
        });
        return;
      }

      setAlertInfo({
        type: 'success',
        message: `Welcome back, ${sessionUser.name} (${sessionUser.role.toUpperCase()})! Redirecting...`
      });
      setTimeout(() => {
        completeAuthRedirect(sessionUser);
      }, 500);
    } catch (err) {
      if (!IS_DEMO_MODE && err?.code === 'EMAIL_NOT_VERIFIED') {
        openVerificationView(trimmedEmail, {
          emailSent: false,
          deliveryStatus: 'required',
          message: err.message
        });
        return;
      }
      if (!IS_DEMO_MODE && err?.code === 'PROFILE_INCOMPLETE') {
        openProfileCompletion({
          email: err?.details?.prefill?.email || trimmedEmail,
          name: err?.details?.prefill?.name || '',
          message: err.message
        });
        return;
      }
      setAlertInfo({
        type: 'danger',
        message: err?.message || 'Unable to sign in right now.'
      });
    } finally {
      setIsLoading(false);
    }
  };

  const handleSkip = () => {
    if (auth?.user) {
      completeAuthRedirect(auth.user);
      return;
    }
    clearPendingAuthIntent();
    const guestDest =
      redirectTarget.startsWith('/saved') || redirectTarget.startsWith('/admin')
        ? '/'
        : redirectTarget;
    if (navigate) {
      navigate(guestDest, {
        replace: true,
        state: preservedReturnFrom && guestDest !== '/' ? { from: preservedReturnFrom } : undefined
      });
    } else if (onGoToDashboard) {
      onGoToDashboard();
    } else {
      setGuestNotice(true);
      setTimeout(() => setGuestNotice(false), 3500);
    }
  };

  const handleGoogleSuccess = useCallback(
    async (profile) => {
      const normEmail = (profile?.email || '').toLowerCase().trim();
      if (!normEmail.endsWith('@chitkara.edu.in')) {
        setIsGoogleLoading(false);
        setAlertInfo({
          type: 'danger',
          message: 'Only official @chitkara.edu.in Google accounts are permitted on UniMart.',
        });
        return;
      }

      let sessionUser;
      try {
        sessionUser = authApi.upsertGoogleUser(profile);
        if (auth?.login) {
          sessionUser = await auth.login(sessionUser, { remember: rememberMe });
        }
      } catch (err) {
        setIsGoogleLoading(false);
        setAlertInfo({
          type: 'danger',
          message: err?.message || 'Unable to sign in with this Google account.',
        });
        return;
      }

      setIsGoogleLoading(false);
      setAlertInfo({
        type: 'success',
        message: `Welcome, ${sessionUser.name}! Signed in via Google (${sessionUser.role.toUpperCase()}). Redirecting...`,
      });

      setTimeout(() => {
        completeAuthRedirect(sessionUser);
      }, 700);
    },
    [auth, completeAuthRedirect, rememberMe]
  );

  const handleGoogleSignIn = async () => {
    if (IS_PUBLIC_SHOWCASE) {
      setAlertInfo({
        type: 'info',
        message: 'Google Sign-In is disabled in the public demo showcase. Use Student A, Student B, or Admin quick-fill above.'
      });
      return;
    }
    if (!IS_DEMO_MODE && !auth?.authConfig?.googleAuthConfigured) {
      setAlertInfo({
        type: 'info',
        message: IS_CLOUD_MODE
          ? 'Google Sign-In is disabled in Cloud Mode until enabled by the site administrator.'
          : 'Google Sign-In is disabled on this server until GOOGLE_CLIENT_ID and backend verification are configured.'
      });
      return;
    }

    if (IS_CLOUD_MODE) {
      setIsGoogleLoading(true);
      setAlertInfo({
        type: 'info',
        message: 'Opening Google Sign-In account picker...'
      });
      try {
        const sessionUser = await auth.loginWithGoogle({ rememberMe });
        setIsGoogleLoading(false);
        setAlertInfo({
          type: 'success',
          message: `Welcome, ${sessionUser.name}! Signed in via Google (${sessionUser.role.toUpperCase()}). Redirecting...`
        });
        setTimeout(() => {
          completeAuthRedirect(sessionUser);
        }, 600);
      } catch (err) {
        setIsGoogleLoading(false);
        if (err?.code === 'PROFILE_INCOMPLETE') {
          openProfileCompletion({
            email: err?.details?.prefill?.email || '',
            name: err?.details?.prefill?.name || '',
            message: err.message
          });
          return;
        }
        const msg = err?.message || 'Google sign-in failed.';
        setAlertInfo({
          type: err?.code === 'GOOGLE_CANCELLED' || msg.includes('cancel') ? 'info' : 'danger',
          message: msg
        });
      }
      return;
    }

    setIsGoogleLoading(true);
    setAlertInfo({
      type: 'info',
      message: 'Opening Google Sign-In account picker...',
    });

    try {
      const profile = await signInWithGoogleOAuth();
      handleGoogleSuccess(profile);
    } catch (err) {
      console.error('[UNIMART] Google sign-in failed:', err);
      setIsGoogleLoading(false);
      const msg = err?.message || 'Google sign-in was cancelled.';
      setAlertInfo({
        type: msg.includes('cancel') ? 'info' : 'danger',
        message: msg,
      });
    }
  };

  const handleGoogleSuccessRef = useRef(handleGoogleSuccess);
  useEffect(() => {
    handleGoogleSuccessRef.current = handleGoogleSuccess;
  }, [handleGoogleSuccess]);

  useEffect(() => {
    if (IS_PUBLIC_SHOWCASE || IS_CLOUD_MODE || (!IS_DEMO_MODE && !auth?.authConfig?.googleAuthConfigured)) {
      return;
    }
    // Initialize Google One Tap / Identity Services in demo mode or when server verification is configured
    initializeGoogleId(
      (profile) => {
        handleGoogleSuccessRef.current(profile);
      },
      (err) => {
        console.warn('[UNIMART] Google One Tap info:', err);
      }
    );
  }, [auth?.authConfig?.googleAuthConfigured]);

  const isAuthLoading = Boolean(auth?.loading || auth?.authStatus === 'loading');
  const isAuthenticated = Boolean(auth?.user);
  const shouldRedirectAway =
    isAuthenticated &&
    !verifyState &&
    !forgotOpen &&
    !profileCompletion &&
    !location.state?.allowAuthenticated;

  useEffect(() => {
    if (!isAuthLoading && shouldRedirectAway) {
      completeAuthRedirect(auth.user);
    }
  }, [isAuthLoading, shouldRedirectAway, auth?.user, completeAuthRedirect]);

  if (isAuthLoading || shouldRedirectAway) {
    return (
      <div
        className="unimart-app-shell d-flex align-items-center justify-content-center"
        style={{ minHeight: '100vh', padding: '2rem' }}
        role="status"
        aria-live="polite"
        aria-label={shouldRedirectAway ? 'Redirecting to marketplace' : 'Checking session'}
      >
        <div className="d-flex align-items-center gap-2 text-muted small fw-medium">
          <div
            className="spinner-border spinner-border-sm"
            style={{ color: 'var(--unimart-maroon, #70182c)' }}
            aria-hidden="true"
          />
          <span>{shouldRedirectAway ? 'Redirecting to marketplace...' : 'Checking session...'}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="unimart-app-shell">
      <DemoShowcaseBanner />
      {/* ================= TOP NAVBAR (In normal flow, not overlapping image) ================= */}
      <nav className="unimart-navbar">
        <a
          href="/"
          className="unimart-brand-link"
          onClick={(e) => {
            e.preventDefault();
            setCurrentPage(1);
          }}
        >
          <div className="unimart-brand-icon">
            <span className="material-symbols-outlined">local_mall</span>
          </div>
          <span>UNIMART</span>
        </a>

        <div className="d-flex align-items-center gap-2">
          {/* Theme Toggle Button */}
          <button
            type="button"
            className="unimart-theme-toggle-btn"
            onClick={toggleTheme}
            title={theme === 'dark' ? "Switch to light mode" : "Switch to dark mode"}
            aria-label="Toggle dark/light theme"
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '50%',
              border: '1px solid var(--unimart-maroon-border, #e3e6ec)',
              background: 'rgba(255, 255, 255, 0.85)',
              color: 'var(--unimart-text-dark, #181b20)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer'
            }}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '19px' }}>
              {theme === 'dark' ? 'light_mode' : 'dark_mode'}
            </span>
          </button>

          {onGoToDashboard && (
            <button
              type="button"
              className="btn btn-sm btn-light border rounded-pill px-3 fw-semibold text-muted d-none d-sm-inline-flex align-items-center gap-1 unimart-guest-btn"
              onClick={handleSkip}
              title={auth?.user ? 'Return to Marketplace' : 'Continue as Guest (View-only mode)'}
            >
              <span>{auth?.user ? 'Back to Marketplace' : 'Explore as Guest'}</span>
              <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>arrow_forward</span>
            </button>
          )}

          <button
            type="button"
            className="unimart-signin-pill"
            onClick={() => openAuth('login')}
          >
            <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>login</span>
            <span>Sign In</span>
          </button>
        </div>
      </nav>

      {/* Screen-Edge Navigation Arrows */}
      <button
        type="button"
        className="unimart-nav-arrow unimart-nav-arrow-left"
        disabled={currentPage === 1}
        onClick={() => setCurrentPage(1)}
        title="Previous Page (Left Arrow Key)"
        aria-label="Previous Page"
      >
        <span className="material-symbols-outlined" aria-hidden="true">chevron_left</span>
      </button>

      <button
        type="button"
        className="unimart-nav-arrow unimart-nav-arrow-right"
        disabled={currentPage === 2}
        onClick={() => setCurrentPage(2)}
        title="Next Page (Right Arrow Key)"
        aria-label="Next Page"
      >
        <span className="material-symbols-outlined" aria-hidden="true">chevron_right</span>
      </button>

      {/* Guest Mode Toast */}
      {guestNotice && (
        <div className="position-fixed top-0 start-50 translate-middle-x mt-4 z-3 shadow rounded-4 p-3 border unimart-guest-toast" style={{ maxWidth: '460px' }}>
          <div className="d-flex align-items-center gap-2">
            <span className="material-symbols-outlined text-success">check_circle</span>
            <span className="small fw-semibold unimart-guest-toast-text">Exploring UNIMART in guest mode. You can log in anytime to buy or list items!</span>
          </div>
        </div>
      )}

      {/* ================= MAIN STAGE ================= */}
      <main id="main-content" tabIndex={-1} className="unimart-main-stage">
        {currentPage === 1 ? (
          /* ---------------- PAGE 1: WELCOME SCREEN ---------------- */
          <div className="unimart-welcome-layout">
            {/* Expansive Responsive Banner Frame matching the reference */}
            <div className="unimart-welcome-artwork-frame">
              <img 
                src={currentWelcomeImg} 
                alt="Student jumping with skateboard" 
              />
            </div>

            <h1 className="unimart-welcome-title">
              Welcome to <span className="maroon-accent">UNIMART</span>
            </h1>

            <p className="unimart-welcome-text">
              Our platform is designed to help students save money by providing an alternative to buying expensive new items, while also allowing them to earn extra cash by selling items they no longer need.
            </p>

            {/* Dots indicator with beside-arrows */}
            <div className="unimart-dots-toolbar">
              <button
                type="button"
                className="unimart-tiny-arrow"
                disabled={true}
                aria-label="Previous"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }} aria-hidden="true">arrow_back_ios_new</span>
              </button>

              <div className="unimart-dots-cluster">
                <button
                  type="button"
                  className="unimart-page-dot active"
                  onClick={() => setCurrentPage(1)}
                  title="Page 1"
                />
                <button
                  type="button"
                  className="unimart-page-dot"
                  onClick={() => setCurrentPage(2)}
                  title="Page 2"
                />
              </div>

              <button
                type="button"
                className="unimart-tiny-arrow"
                onClick={() => setCurrentPage(2)}
                aria-label="Next"
                title="Next Page"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }} aria-hidden="true">arrow_forward_ios</span>
              </button>
            </div>

            {/* Continue Button */}
            <button
              type="button"
              className="unimart-btn-continue"
              onClick={() => setCurrentPage(2)}
            >
              <span>Continue to UNIMART</span>
              <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                arrow_forward
              </span>
            </button>
          </div>
        ) : (
          /* ---------------- PAGE 2: CAMPUS GATEWAY (MATCHES REFERENCE PROPORTIONS) ---------------- */
          <div className="unimart-gateway-layout">
            {/* Expansive Artwork Banner with full bench, trees, and path visible */}
            <div className="unimart-gateway-artwork-frame">
              <img 
                src={currentCampusImg} 
                alt="Campus street and park scenery" 
              />
            </div>

            {/* Brand Title: Serif Italic */}
            <div className="unimart-brand-title-serif">
              UNIMART
            </div>

            {/* Dots Toolbar with beside-arrows */}
            <div className="unimart-dots-toolbar">
              <button
                type="button"
                className="unimart-tiny-arrow"
                onClick={() => setCurrentPage(1)}
                aria-label="Previous Page"
                title="Previous Page"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>arrow_back_ios_new</span>
              </button>

              <div className="unimart-dots-cluster">
                <button
                  type="button"
                  className="unimart-page-dot"
                  onClick={() => setCurrentPage(1)}
                  title="Page 1"
                />
                <button
                  type="button"
                  className="unimart-page-dot active"
                  onClick={() => setCurrentPage(2)}
                  title="Page 2"
                />
              </div>

              <button
                type="button"
                className="unimart-tiny-arrow"
                disabled={true}
                aria-label="Next"
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>arrow_forward_ios</span>
              </button>
            </div>

            {/* Login & Register Buttons (Pill layout) */}
            <div className="unimart-actions-row">
              <button
                type="button"
                className="unimart-login-pill-btn"
                onClick={() => openAuth('login')}
              >
                <span>Login</span>
              </button>

              {!IS_PUBLIC_SHOWCASE && (
                <button
                  type="button"
                  className="unimart-register-pill-btn"
                  onClick={() => openAuth('register')}
                >
                  <span>Register</span>
                </button>
              )}
            </div>

            {/* or Skip */}
            <div>
              <button
                type="button"
                className="unimart-skip-btn"
                onClick={handleSkip}
              >
                or Skip
              </button>
            </div>
          </div>
        )}
      </main>

      {/* ================= CLEAN FOOTER ================= */}
      <footer className="unimart-page-footer">
        <div>
          <span>© {new Date().getFullYear()} UNIMART — Campus E-Commerce Platform.</span>
        </div>
        <div className="d-flex flex-wrap justify-content-center gap-3 gap-md-4">
          <button
            type="button"
            className="btn btn-link p-0 text-muted small text-decoration-none"
            onClick={() => setCurrentPage(currentPage === 1 ? 2 : 1)}
          >
            {currentPage === 1 ? 'Go to Campus Gateway →' : '← Back to Welcome'}
          </button>
          <button
            type="button"
            className="btn btn-link p-0 text-muted small text-decoration-none"
            onClick={() => setInfoTopic('safety')}
          >
            Safety Guidelines
          </button>
          <button
            type="button"
            className="btn btn-link p-0 text-muted small text-decoration-none"
            onClick={() => setInfoTopic('terms')}
          >
            Terms of Service
          </button>
        </div>
      </footer>

      {/* ================= CLEAN POPUP MODAL ================= */}
      {isModalOpen && (
        <div
          className="unimart-popup-overlay"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsModalOpen(false);
          }}
        >
          <div
            ref={authDialogRef}
            className="unimart-popup-box"
            role="dialog"
            aria-modal="true"
            aria-label={modalMode === 'login' ? 'Sign In to UNIMART' : 'Create an Account'}
          >
            {/* Close Button */}
            <button
              type="button"
              className="unimart-close-btn"
              onClick={() => setIsModalOpen(false)}
              aria-label="Close"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>close</span>
            </button>

            {/* Header */}
            <div className="text-center mb-4">
              <div className="unimart-brand-icon mx-auto mb-2">
                <span className="material-symbols-outlined">
                  {profileCompletion && !IS_DEMO_MODE
                    ? 'badge'
                    : verifyState && !IS_DEMO_MODE
                      ? 'mark_email_read'
                      : 'local_mall'}
                </span>
              </div>
              <h4 className="fw-bold mb-1" style={{ letterSpacing: '-0.02em', color: 'var(--unimart-text-dark)' }}>
                {profileCompletion && !IS_DEMO_MODE
                  ? 'Complete Student Profile'
                  : verifyState && !IS_DEMO_MODE
                    ? 'Verify College Email'
                    : modalMode === 'login'
                      ? 'Sign In to UNIMART'
                      : 'Create an Account'}
              </h4>
              <p className="text-muted small mb-0">
                {profileCompletion && !IS_DEMO_MODE
                  ? <>Student details required for <strong>{profileCompletion.email}</strong></>
                  : verifyState && !IS_DEMO_MODE
                    ? <>Verification required for <strong>{verifyState.email}</strong></>
                    : modalMode === 'login'
                      ? 'Access your campus marketplace items and chats.'
                      : 'Join fellow students to buy and sell on campus.'}
              </p>
            </div>

            {profileCompletion && !IS_DEMO_MODE ? (
              <div className="unimart-verify-panel">
                {profileCompletion.message && (
                  <div className="alert alert-light border py-2 px-3 small rounded-3 mb-3 d-flex align-items-start gap-2">
                    <span className="material-symbols-outlined mt-1" style={{ fontSize: '18px' }}>info</span>
                    <span>{profileCompletion.message}</span>
                  </div>
                )}
                {profileError && (
                  <div className="unimart-forgot-alert error mb-3">
                    <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>error</span>
                    <span>{profileError}</span>
                  </div>
                )}
                <form onSubmit={handleCompleteProfileSubmit} noValidate>
                  <div className="mb-3">
                    <label htmlFor="profile-complete-name" className="form-label small fw-semibold text-dark mb-1">
                      Full Name <span className="text-danger">*</span>
                    </label>
                    <div className="unimart-input-group">
                      <input
                        id="profile-complete-name"
                        type="text"
                        required
                        className="unimart-form-field"
                        placeholder="e.g. Aarav Sharma"
                        value={profileFullName}
                        onChange={(e) => setProfileFullName(e.target.value)}
                      />
                      <span className="material-symbols-outlined unimart-input-icon">person</span>
                    </div>
                  </div>
                  <div className="mb-3">
                    <label htmlFor="profile-complete-student-id" className="form-label small fw-semibold text-dark mb-1">
                      Student ID <span className="text-danger">*</span>
                    </label>
                    <div className="unimart-input-group">
                      <input
                        id="profile-complete-student-id"
                        type="text"
                        required
                        className="unimart-form-field"
                        placeholder="4 to 15 digits"
                        value={profileStudentId}
                        onChange={(e) => setProfileStudentId(e.target.value)}
                      />
                      <span className="material-symbols-outlined unimart-input-icon">badge</span>
                    </div>
                  </div>
                  <div className="mb-3">
                    <label htmlFor="profile-complete-department" className="form-label small fw-semibold text-dark mb-1">
                      Department (Optional)
                    </label>
                    <div className="unimart-input-group">
                      <input
                        id="profile-complete-department"
                        type="text"
                        className="unimart-form-field"
                        placeholder="e.g. Computer Science & Engineering"
                        value={profileDepartment}
                        onChange={(e) => setProfileDepartment(e.target.value)}
                      />
                      <span className="material-symbols-outlined unimart-input-icon">school</span>
                    </div>
                  </div>
                  <button
                    id="profile-complete-submit-btn"
                    type="submit"
                    className="unimart-register-pill-btn w-100"
                    disabled={profileLoading}
                  >
                    {profileLoading ? (
                      <>
                        <span className="spinner-border spinner-border-sm text-white" role="status"></span>
                        <span>Saving profile...</span>
                      </>
                    ) : (
                      <>
                        <span>Save Profile &amp; Continue</span>
                        <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>verified_user</span>
                      </>
                    )}
                  </button>
                </form>
                <button
                  type="button"
                  className="unimart-forgot-back-btn mt-2"
                  onClick={() => {
                    setProfileCompletion(null);
                    setProfileError('');
                    setModalMode('login');
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>arrow_back</span>
                  Back to Sign In
                </button>
              </div>
            ) : verifyState && !IS_DEMO_MODE ? (
              <div className="unimart-verify-panel">
                {verifyState.message && (
                  <div className={`alert ${verifyState.emailSent ? 'alert-light border' : 'alert-warning'} py-2 px-3 small rounded-3 mb-3 d-flex align-items-start gap-2`}>
                    <span className="material-symbols-outlined mt-1" style={{ fontSize: '18px' }}>
                      {verifyState.emailSent ? 'mail' : 'info'}
                    </span>
                    <span>{verifyState.message}</span>
                  </div>
                )}

                {verifyError && (
                  <div className="unimart-forgot-alert error mb-3">
                    <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>error</span>
                    <span>{verifyError}</span>
                  </div>
                )}
                {verifySuccess && (
                  <div className="unimart-forgot-alert success mb-3">
                    <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>check_circle</span>
                    <span>{verifySuccess}</span>
                  </div>
                )}

                {isCloudLinkVerification ? (
                  <form onSubmit={handleVerifyEmailSubmit} noValidate>
                    <p className="small text-muted mb-3">
                      Open your <strong>@chitkara.edu.in</strong> inbox (and check Spam/Junk), click the signed verification link from UniMart, then continue below. If the link expired, request a fresh link.
                    </p>
                    <button
                      id="verify-email-submit-btn"
                      type="submit"
                      className="unimart-register-pill-btn w-100"
                      disabled={verifyLoading}
                    >
                      {verifyLoading ? (
                        <>
                          <span className="spinner-border spinner-border-sm text-white" role="status"></span>
                          <span>Checking verification...</span>
                        </>
                      ) : (
                        <>
                          <span>I&apos;ve Verified My Email — Continue</span>
                          <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>verified</span>
                        </>
                      )}
                    </button>
                  </form>
                ) : (
                  <form onSubmit={handleVerifyEmailSubmit} noValidate>
                    <div className="mb-3">
                      <label className="form-label small fw-semibold text-dark mb-2 d-block text-center">
                        Enter 6-digit verification code
                      </label>
                      <div className="unimart-otp-boxes" onPaste={handleVerifyOtpPaste}>
                        {verifyOtpInputs.map((val, i) => (
                          <input
                            key={i}
                            id={`verify-otp-digit-${i + 1}`}
                            type="text"
                            inputMode="numeric"
                            maxLength={1}
                            aria-label={`Verification digit ${i + 1}`}
                            className={`unimart-otp-box ${val ? 'filled' : ''}`}
                            value={val}
                            ref={(el) => { verifyOtpRefs.current[i] = el; }}
                            onChange={(e) => handleVerifyOtpInput(i, e.target.value)}
                            onKeyDown={(e) => handleVerifyOtpKeyDown(i, e)}
                            autoFocus={i === 0}
                          />
                        ))}
                      </div>
                    </div>

                    <button
                      id="verify-email-submit-btn"
                      type="submit"
                      className="unimart-register-pill-btn w-100"
                      disabled={verifyLoading}
                    >
                      {verifyLoading ? (
                        <>
                          <span className="spinner-border spinner-border-sm text-white" role="status"></span>
                          <span>Verifying...</span>
                        </>
                      ) : (
                        <>
                          <span>Verify Email &amp; Sign In</span>
                          <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>verified</span>
                        </>
                      )}
                    </button>
                  </form>
                )}

                <button
                  id="verify-resend-btn"
                  type="button"
                  className="unimart-forgot-back-btn mt-2"
                  disabled={verifyResending || verifyCooldown > 0 || (!isCloudLinkVerification && !auth?.authConfig?.emailDeliveryConfigured)}
                  onClick={handleResendVerification}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>refresh</span>
                  {!isCloudLinkVerification && !auth?.authConfig?.emailDeliveryConfigured
                    ? 'Email delivery unavailable (SMTP unconfigured)'
                    : verifyCooldown > 0
                      ? `Resend ${isCloudLinkVerification ? 'link' : 'code'} in ${verifyCooldown}s`
                      : verifyResending
                        ? `Sending ${isCloudLinkVerification ? 'link' : 'code'}...`
                        : `Resend verification ${isCloudLinkVerification ? 'link' : 'code'}`}
                </button>

                <button
                  type="button"
                  className="unimart-forgot-back-btn mt-1"
                  onClick={() => {
                    setVerifyState(null);
                    setModalMode('login');
                    setAlertInfo(null);
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>arrow_back</span>
                  Back to Sign In
                </button>
              </div>
            ) : (
              <>
            {/* Tabs */}
            <div className="unimart-tabs-toggle">
              <button
                type="button"
                className={`unimart-tab-btn ${modalMode === 'login' ? 'active' : ''}`}
                onClick={() => {
                  setModalMode('login');
                  setAlertInfo(null);
                }}
              >
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>login</span>
                <span>{IS_PUBLIC_SHOWCASE ? 'Demo Sign In' : 'Sign In'}</span>
              </button>
              {!IS_PUBLIC_SHOWCASE && (
                <button
                  type="button"
                  className={`unimart-tab-btn ${modalMode === 'register' ? 'active' : ''}`}
                  onClick={() => {
                    setModalMode('register');
                    setAlertInfo(null);
                  }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>person_add</span>
                  <span>Register</span>
                </button>
              )}
            </div>

            {IS_PUBLIC_SHOWCASE && <DemoShowcaseBanner compact={true} />}

            {/* Alert banner */}
            {alertInfo && (
              <div className={`alert ${alertInfo.type === 'success' ? 'alert-success' : alertInfo.type === 'danger' ? 'alert-danger' : 'alert-light border'} py-2 px-3 small rounded-3 mb-3 d-flex align-items-center gap-2`}>
                <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>
                  {alertInfo.type === 'success' ? 'check_circle' : alertInfo.type === 'danger' ? 'error' : 'info'}
                </span>
                <span>{alertInfo.message}</span>
              </div>
            )}

            {/* Form */}
            <form onSubmit={handleSubmit} noValidate>
              {modalMode === 'register' && (
                <>
                  <div className="mb-3">
                    <label htmlFor="login-fullname" className="form-label small fw-semibold text-dark mb-1">
                      Full Name <span className="text-danger">*</span>
                    </label>
                    <div className="unimart-input-group">
                      <input
                        id="login-fullname"
                        type="text"
                        required
                        autoComplete="name"
                        className={`unimart-form-field ${fieldErrors.fullName ? 'border-danger' : ''}`}
                        placeholder="e.g. Satkar Singh"
                        value={fullName}
                        onChange={(e) => setFullName(e.target.value)}
                      />
                      <span className="material-symbols-outlined unimart-input-icon">person</span>
                    </div>
                    {fieldErrors.fullName && (
                      <div className="text-danger small mt-1">{fieldErrors.fullName}</div>
                    )}
                  </div>

                  <div className="mb-3">
                    <label htmlFor="login-student-id" className="form-label small fw-semibold text-dark mb-1">
                      Student ID <span className="text-danger">*</span>
                    </label>
                    <div className="unimart-input-group">
                      <input
                        id="login-student-id"
                        type="text"
                        required
                        autoComplete="off"
                        className={`unimart-form-field ${fieldErrors.studentId ? 'border-danger' : ''}`}
                        placeholder="e.g. 2110990696"
                        value={studentId}
                        onChange={(e) => setStudentId(e.target.value)}
                      />
                      <span className="material-symbols-outlined unimart-input-icon">badge</span>
                    </div>
                    {fieldErrors.studentId && (
                      <div className="text-danger small mt-1">{fieldErrors.studentId}</div>
                    )}
                  </div>
                </>
              )}

              {/* Email */}
              <div className="mb-3">
                <div className="d-flex justify-content-between align-items-center flex-wrap gap-1 mb-1">
                  <label htmlFor="login-email" className="form-label small fw-semibold text-dark mb-0">
                    College Email <span className="text-danger">*</span>
                  </label>
                  {modalMode === 'login' && IS_DEMO_MODE && (
                    <div className="d-flex flex-wrap gap-1">
                      <button
                        type="button"
                        className="unimart-demo-btn"
                        onClick={() => handleDemoFill('student_a')}
                        title="Fill Student A (Satkar)"
                      >
                        <span>Student A</span>
                      </button>
                      <button
                        type="button"
                        className="unimart-demo-btn"
                        onClick={() => handleDemoFill('student_b')}
                        title="Fill Student B (Priya)"
                      >
                        <span>Student B</span>
                      </button>
                      <button
                        type="button"
                        className="unimart-demo-btn"
                        onClick={() => handleDemoFill('admin')}
                        title="Fill Admin (Campus Admin)"
                      >
                        <span>Admin</span>
                      </button>
                    </div>
                  )}
                </div>
                <div className="unimart-input-group">
                  <input
                    id="login-email"
                    type="email"
                    required
                    readOnly={IS_PUBLIC_SHOWCASE}
                    autoComplete="email"
                    className={`unimart-form-field ${fieldErrors.email ? 'border-danger' : ''}`}
                    placeholder={IS_PUBLIC_SHOWCASE ? 'Select Student A, Student B, or Admin above' : 'student@chitkara.edu.in'}
                    value={email}
                    onChange={(e) => { if (!IS_PUBLIC_SHOWCASE) setEmail(e.target.value); }}
                  />
                  <span className="material-symbols-outlined unimart-input-icon">mail</span>
                </div>
                {fieldErrors.email ? (
                  <div className="text-danger small mt-1">{fieldErrors.email}</div>
                ) : modalMode === 'register' ? (
                  <div className="text-muted small mt-1" style={{ fontSize: '0.75rem' }}>
                    Must be your verified Chitkara email (@chitkara.edu.in)
                  </div>
                ) : null}
              </div>

              {/* Password */}
              <div className="mb-3">
                <div className="d-flex justify-content-between align-items-center mb-1">
                  <label htmlFor="login-password" className="form-label small fw-semibold text-dark mb-0">
                    Password <span className="text-danger">*</span>
                  </label>
                  {modalMode === 'login' && !IS_PUBLIC_SHOWCASE && (
                    <button
                      type="button"
                      className="unimart-forgot-link"
                      onClick={openForgotPassword}
                    >
                      Forgot password?
                    </button>
                  )}
                </div>
                <div className="unimart-input-group">
                  <input
                    id="login-password"
                    type={showPassword ? 'text' : 'password'}
                    required
                    readOnly={IS_PUBLIC_SHOWCASE}
                    autoComplete={modalMode === 'login' ? 'current-password' : 'new-password'}
                    className={`unimart-form-field ${fieldErrors.password ? 'border-danger' : ''}`}
                    placeholder={IS_PUBLIC_SHOWCASE ? 'Auto-filled by demo account' : 'Enter password'}
                    value={password}
                    onChange={(e) => { if (!IS_PUBLIC_SHOWCASE) setPassword(e.target.value); }}
                  />
                  <span className="material-symbols-outlined unimart-input-icon">lock</span>
                  <button
                    type="button"
                    className="unimart-input-toggle"
                    onClick={() => setShowPassword(!showPassword)}
                    title={showPassword ? 'Hide password' : 'Show password'}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    aria-pressed={showPassword}
                  >
                    <span className="material-symbols-outlined">
                      {showPassword ? 'visibility_off' : 'visibility'}
                    </span>
                  </button>
                </div>
                {fieldErrors.password && (
                  <div className="text-danger small mt-1">{fieldErrors.password}</div>
                )}
              </div>

              {/* Confirm Password (Registration only) */}
              {modalMode === 'register' && (
                <div className="mb-3">
                  <label htmlFor="login-confirm-password" className="form-label small fw-semibold text-dark mb-1">
                    Confirm Password <span className="text-danger">*</span>
                  </label>
                  <div className="unimart-input-group">
                    <input
                      id="login-confirm-password"
                      type={showPassword ? 'text' : 'password'}
                      required
                      autoComplete="new-password"
                      className={`unimart-form-field ${fieldErrors.confirmPassword ? 'border-danger' : ''}`}
                      placeholder="Confirm password"
                      value={confirmPassword}
                      onChange={(e) => setConfirmPassword(e.target.value)}
                    />
                    <span className="material-symbols-outlined unimart-input-icon">lock_reset</span>
                  </div>
                  {fieldErrors.confirmPassword && (
                    <div className="text-danger small mt-1">{fieldErrors.confirmPassword}</div>
                  )}
                </div>
              )}

              {/* Remember me */}
              <div className="form-check mb-3">
                <input
                  type="checkbox"
                  className="form-check-input"
                  id="modalRemember"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  style={{ accentColor: 'var(--unimart-maroon)' }}
                />
                <label className="form-check-label small text-muted" htmlFor="modalRemember">
                  Remember this device
                </label>
              </div>

              {/* Submit button */}
              <button
                type="submit"
                className="unimart-register-pill-btn w-100"
                disabled={isLoading}
              >
                {isLoading ? (
                  <>
                    <span className="spinner-border spinner-border-sm text-white" role="status"></span>
                    <span>Signing in...</span>
                  </>
                ) : (
                  <>
                    <span>{modalMode === 'login' ? 'Sign In to UNIMART' : 'Join Campus Marketplace'}</span>
                    <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>arrow_forward</span>
                  </>
                )}
              </button>
            </form>

            {/* Divider */}
            <div className="text-center my-3 position-relative">
              <hr className="my-2" />
              <span className="unimart-divider-badge px-2 text-muted small position-absolute top-50 start-50 translate-middle" style={{ fontSize: '0.75rem' }}>
                or
              </span>
            </div>

            {/* Google SSO */}
            <button
              type="button"
              className="unimart-sso-btn"
              onClick={handleGoogleSignIn}
              disabled={IS_PUBLIC_SHOWCASE || isGoogleLoading || isLoading}
              title={IS_PUBLIC_SHOWCASE ? 'Disabled in the public demo showcase' : undefined}
            >
              {isGoogleLoading ? (
                <>
                  <span className="spinner-border spinner-border-sm text-primary" role="status" aria-hidden="true"></span>
                  <span>Connecting with Google...</span>
                </>
              ) : (
                <>
                  <svg width="18" height="18" viewBox="0 0 24 24">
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
                      d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
                    />
                    <path
                      fill="#EA4335"
                      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
                    />
                  </svg>
                  <span>{IS_PUBLIC_SHOWCASE ? 'Google Sign-In unavailable in public demo' : 'Continue with College Google'}</span>
                </>
              )}
            </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* ================= FORGOT PASSWORD MODAL ================= */}
      {forgotOpen && (
        <div
          className="unimart-popup-overlay"
          role="presentation"
          onClick={(e) => { if (e.target === e.currentTarget) closeForgotPassword(); }}
        >
          <div
            ref={forgotDialogRef}
            className="unimart-popup-box unimart-forgot-box"
            role="dialog"
            aria-modal="true"
            aria-label="Password recovery"
          >
            {/* Close */}
            <button
              type="button"
              className="unimart-close-btn"
              onClick={closeForgotPassword}
              aria-label="Close password recovery dialog"
            >
              <span className="material-symbols-outlined" style={{ fontSize: '20px' }}>close</span>
            </button>

            {/* Step indicator (OTP flow only) */}
            {!isCloudLinkReset && (
              <div className="unimart-forgot-steps">
                {['email', 'otp', 'reset'].map((s, i) => (
                  <div key={s} className={`unimart-forgot-step-dot ${forgotStep === s ? 'active' : (['otp','reset'].includes(forgotStep) && i === 0) || (forgotStep === 'reset' && i === 1) ? 'done' : ''}`}>
                    <span className="material-symbols-outlined" style={{ fontSize: '14px' }}>
                      {((['otp','reset'].includes(forgotStep) && i === 0) || (forgotStep === 'reset' && i === 1)) ? 'check' : i === 0 ? 'mail' : i === 1 ? 'pin' : 'lock_reset'}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {/* Header */}
            <div className="text-center mb-3">
              <div className={`unimart-forgot-icon-circle mb-2 ${ forgotStep === 'otp' ? 'otp' : forgotStep === 'reset' ? 'reset' : '' }`}>
                <span className="material-symbols-outlined" style={{ fontSize: '26px' }}>
                  {forgotStep === 'email' ? 'lock_person' : forgotStep === 'otp' ? 'mark_email_read' : 'lock_reset'}
                </span>
              </div>
              <h5 className="fw-bold mb-1" style={{ letterSpacing: '-0.02em', color: 'var(--unimart-text-dark)' }}>
                {forgotStep === 'email' && 'Forgot Password?'}
                {forgotStep === 'otp' && 'Enter OTP'}
                {forgotStep === 'reset' && 'Set New Password'}
              </h5>
              <p className="text-muted small mb-0" style={{ fontSize: '0.82rem' }}>
                {forgotStep === 'email' &&
                  (isCloudLinkReset
                    ? "Enter your registered college email and we'll send you a secure password-reset link."
                    : "Enter your registered college email and we'll send you a 6-digit OTP.")}
                {forgotStep === 'otp' && (
                  <>
                    OTP sent to <strong>{forgotEmail}</strong>.<br />
                    Valid for <strong>10 minutes</strong>.
                  </>
                )}
                {forgotStep === 'reset' && 'Choose a strong new password for your account.'}
              </p>
            </div>

            {/* Error / Success banners */}
            {forgotError && (
              <div className="unimart-forgot-alert error">
                <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>error</span>
                <span>{forgotError}</span>
              </div>
            )}
            {forgotSuccess && (
              <>
                <div className="unimart-forgot-alert success">
                  <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>check_circle</span>
                  <span>{forgotSuccess}</span>
                </div>
                {isCloudLinkReset && (
                  <button
                    type="button"
                    className="unimart-forgot-back-btn mt-2"
                    onClick={() => { closeForgotPassword(); openAuth('login'); }}
                  >
                    <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>arrow_back</span>
                    Back to Sign In
                  </button>
                )}
              </>
            )}

            {/* Demo mode OTP banner */}
            {IS_DEMO_MODE && simulatedOtp && forgotStep === 'otp' && (
              <div className="unimart-forgot-alert demo">
                <span className="material-symbols-outlined" style={{ fontSize: '17px' }}>science</span>
                <span>
                  <strong>Demo simulation only:</strong> Your test OTP is{' '}
                  <span className="unimart-otp-demo-code">{simulatedOtp}</span>
                  <br />
                  <span style={{ fontSize: '0.75rem', opacity: 0.8 }}>Resets only in this browser session. Server email OTP requires backend integration (M3).</span>
                </span>
              </div>
            )}

            {/* ── STEP 1: Email ── */}
            {forgotStep === 'email' && !forgotSuccess && (
              <form onSubmit={handleForgotEmailSubmit} noValidate>
                <div className="mb-3">
                  <label htmlFor="forgot-email" className="form-label small fw-semibold text-dark mb-1">
                    Registered College Email <span className="text-danger">*</span>
                  </label>
                  <div className="unimart-input-group">
                    <input
                      id="forgot-email"
                      type="email"
                      required
                      autoFocus
                      autoComplete="email"
                      className="unimart-form-field"
                      placeholder="student@chitkara.edu.in"
                      value={forgotEmail}
                      onChange={(e) => { setForgotEmail(e.target.value); setForgotError(''); }}
                    />
                    <span className="material-symbols-outlined unimart-input-icon">mail</span>
                  </div>
                </div>
                <button
                  type="submit"
                  className="unimart-register-pill-btn w-100"
                  disabled={forgotLoading}
                >
                  {forgotLoading ? (
                    <><span className="spinner-border spinner-border-sm text-white" role="status"></span><span>{isCloudLinkReset ? 'Sending link...' : 'Sending OTP...'}</span></>
                  ) : (
                    <><span>{isCloudLinkReset ? 'Send Password Reset Link' : 'Send OTP to Email'}</span><span className="material-symbols-outlined" style={{ fontSize: '18px' }}>send</span></>
                  )}
                </button>
                <button
                  type="button"
                  className="unimart-forgot-back-btn mt-2"
                  onClick={() => { closeForgotPassword(); openAuth('login'); }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>arrow_back</span>
                  Back to Sign In
                </button>
              </form>
            )}

            {/* ── STEP 2: OTP ── */}
            {forgotStep === 'otp' && !forgotSuccess && (
              <form onSubmit={handleOtpSubmit} noValidate>
                <div className="mb-3">
                  <label className="form-label small fw-semibold text-dark mb-2 d-block text-center">
                    Enter the 6-digit OTP
                  </label>
                  <div className="unimart-otp-boxes" onPaste={handleOtpPaste}>
                    {otpInputs.map((val, i) => (
                      <input
                        key={i}
                        type="text"
                        inputMode="numeric"
                        maxLength={1}
                        aria-label={`OTP digit ${i + 1}`}
                        className={`unimart-otp-box ${val ? 'filled' : ''}`}
                        value={val}
                        ref={(el) => { otpInputRefs.current[i] = el; }}
                        onChange={(e) => handleOtpInput(i, e.target.value)}
                        onKeyDown={(e) => handleOtpKeyDown(i, e)}
                        autoFocus={i === 0}
                      />
                    ))}
                  </div>
                </div>
                <button
                  type="submit"
                  className="unimart-register-pill-btn w-100"
                >
                  <span>Verify OTP</span>
                  <span className="material-symbols-outlined" style={{ fontSize: '18px' }}>verified</span>
                </button>
                <button
                  type="button"
                  className="unimart-forgot-back-btn mt-2"
                  onClick={() => { setForgotStep('email'); setForgotError(''); setOtpInputs(['','','','','','']); }}
                >
                  <span className="material-symbols-outlined" style={{ fontSize: '16px' }}>arrow_back</span>
                  Resend OTP
                </button>
              </form>
            )}

            {/* ── STEP 3: New Password ── */}
            {forgotStep === 'reset' && !forgotSuccess && (
              <form onSubmit={handleResetPasswordSubmit} noValidate>
                <div className="mb-3">
                  <label htmlFor="forgot-new-password" className="form-label small fw-semibold text-dark mb-1">
                    New Password <span className="text-danger">*</span>
                  </label>
                  <div className="unimart-input-group">
                    <input
                      id="forgot-new-password"
                      type={showNewPassword ? 'text' : 'password'}
                      required
                      autoFocus
                      autoComplete="new-password"
                      className="unimart-form-field"
                      placeholder={`At least ${minPasswordLength} characters`}
                      value={newPassword}
                      onChange={(e) => { setNewPassword(e.target.value); setForgotError(''); }}
                    />
                    <span className="material-symbols-outlined unimart-input-icon">lock</span>
                    <button
                      type="button"
                      className="unimart-input-toggle"
                      onClick={() => setShowNewPassword(!showNewPassword)}
                      title={showNewPassword ? 'Hide password' : 'Show password'}
                      aria-label={showNewPassword ? 'Hide password' : 'Show password'}
                      aria-pressed={showNewPassword}
                    >
                      <span className="material-symbols-outlined">{showNewPassword ? 'visibility_off' : 'visibility'}</span>
                    </button>
                  </div>
                </div>
                <div className="mb-3">
                  <label htmlFor="forgot-confirm-password" className="form-label small fw-semibold text-dark mb-1">
                    Confirm New Password <span className="text-danger">*</span>
                  </label>
                  <div className="unimart-input-group">
                    <input
                      id="forgot-confirm-password"
                      type={showNewPassword ? 'text' : 'password'}
                      required
                      autoComplete="new-password"
                      className="unimart-form-field"
                      placeholder="Repeat new password"
                      value={confirmNewPassword}
                      onChange={(e) => { setConfirmNewPassword(e.target.value); setForgotError(''); }}
                    />
                    <span className="material-symbols-outlined unimart-input-icon">lock_reset</span>
                  </div>
                </div>
                <button
                  type="submit"
                  className="unimart-register-pill-btn w-100"
                  disabled={forgotLoading}
                >
                  {forgotLoading ? (
                    <><span className="spinner-border spinner-border-sm text-white" role="status"></span><span>Resetting...</span></>
                  ) : (
                    <><span>Reset Password</span><span className="material-symbols-outlined" style={{ fontSize: '18px' }}>check_circle</span></>
                  )}
                </button>
              </form>
            )}
          </div>
        </div>
      )}

      <CampusInfoModal topic={infoTopic} onClose={() => setInfoTopic(null)} />
    </div>
  );
}
