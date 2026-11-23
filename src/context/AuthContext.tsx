import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { User, UserRole } from '../types';
import { api, getAuthToken, setAuthToken, removeAuthToken, registerAuthExpiredHandler } from '../services/api';

export interface SessionNotice {
  type: 'expired' | 'transient';
  message: string;
}

interface AuthContextType {
  user: User | null;
  role: UserRole;
  token: string | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  sessionNotice: SessionNotice | null;
  clearSessionNotice: () => void;
  retrySessionCheck: () => Promise<void>;
  login: (email: string, password?: string) => Promise<User>;
  mockOtpLogin: (email: string, otp: string, role?: UserRole) => Promise<User>;
  mobileOtpLogin: (mobile: string, otp: string, challengeId?: string) => Promise<User>;
  quickLogin: (targetRole: UserRole) => Promise<User>;
  register: (data: any) => Promise<User>;
  logout: () => Promise<void>;
  refreshUser: (options?: { force?: boolean }) => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// Module-level deduplication so React StrictMode double-invocation only executes
// one GET /api/auth/me request for a given startup check.
let inFlightMePromise: Promise<User> | null = null;

function fetchMeDeduplicated(force = false): Promise<User> {
  if (!force && inFlightMePromise) {
    return inFlightMePromise;
  }
  const req = api.getMe().finally(() => {
    if (inFlightMePromise === req) {
      inFlightMePromise = null;
    }
  });
  inFlightMePromise = req;
  return req;
}

export const PRESET_ACCOUNTS: Record<UserRole, { email: string; name: string; password: string; roleName: string }> = {
  customer: {
    email: 'ramesh@tatito.in',
    name: 'Ramesh Kumar Chennur',
    password: 'Password@123',
    roleName: 'Customer',
  },
  agent: {
    email: 'agent@tatito.in',
    name: 'Siva Reddy (DSA)',
    password: 'Password@123',
    roleName: 'Channel Partner / DSA',
  },
  credit_officer: {
    email: 'credit@tatito.in',
    name: 'Lakshmi Narayana Rao',
    password: 'Password@123',
    roleName: 'Credit Underwriter',
  },
  admin: {
    email: 'admin@tatitofinance.com',
    name: 'Ankalaiah Bandlamudi',
    password: 'Password@123',
    roleName: 'Branch Administrator',
  },
  super_admin: {
    email: 'superadmin@tatitofinance.com',
    name: 'M/s. Tatito Projects — Super Admin',
    password: 'Password@123',
    roleName: 'Super Administrator',
  },
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const navigate = useNavigate();
  const location = useLocation();
  const [user, setUser] = useState<User | null>(null);
  const [token, setTokenState] = useState<string | null>(() => getAuthToken());
  const [isLoading, setIsLoading] = useState<boolean>(() => Boolean(getAuthToken()));
  const [sessionNotice, setSessionNotice] = useState<SessionNotice | null>(null);

  const pathnameRef = React.useRef(location.pathname);
  const navigateRef = React.useRef(navigate);
  pathnameRef.current = location.pathname;
  navigateRef.current = navigate;

  const clearExpiredSession = useCallback((redirectToLogin = true) => {
    removeAuthToken();
    setTokenState(null);
    setUser(null);
    setSessionNotice((prev) =>
      prev?.type === 'expired'
        ? prev
        : {
            type: 'expired',
            message: 'Your session expired. Please sign in again.',
          }
    );
    if (redirectToLogin && pathnameRef.current !== '/login' && pathnameRef.current !== '/register') {
      navigateRef.current('/login', { replace: true });
    }
  }, []);

  const refreshUser = useCallback(
    async (options?: { force?: boolean }) => {
      const currentToken = getAuthToken();
      if (!currentToken) {
        setUser(null);
        setTokenState(null);
        setIsLoading(false);
        return;
      }

      setIsLoading(true);
      try {
        const userData = await fetchMeDeduplicated(Boolean(options?.force));
        setUser(userData);
        setTokenState(currentToken);
        setSessionNotice(null);
      } catch (err: any) {
        const status = err?.status;
        const isConfirmedAuthFailure = status === 401 || status === 403 || err?.isAuthError;

        if (isConfirmedAuthFailure) {
          // Stale/expired/invalid JWT: clear stored session once and show user-friendly prompt
          clearExpiredSession(true);
        } else {
          // Temporary network or 5xx server failure: preserve stored credentials & offer retry
          setSessionNotice({
            type: 'transient',
            message: 'Temporary connection issue while checking your session. Stored credentials kept — please retry.',
          });
        }
      } finally {
        setIsLoading(false);
      }
    },
    [clearExpiredSession]
  );

  useEffect(() => {
    registerAuthExpiredHandler(() => {
      clearExpiredSession(true);
    });
  }, [clearExpiredSession]);

  useEffect(() => {
    void refreshUser();
  }, [refreshUser]);

  const clearSessionNotice = useCallback(() => {
    setSessionNotice(null);
  }, []);

  const retrySessionCheck = useCallback(async () => {
    await refreshUser({ force: true });
  }, [refreshUser]);

  const login = async (email: string, password = 'Password@123'): Promise<User> => {
    const res = await api.login({ email, password });
    if (res.access_token) {
      setAuthToken(res.access_token);
      setTokenState(res.access_token);
    }
    setSessionNotice(null);
    setUser(res.user);
    return res.user;
  };

  const mockOtpLogin = async (email: string, otp: string, _desiredRole: UserRole = 'customer'): Promise<User> => {
    if (!otp || otp.length < 4) {
      throw new Error('Please enter a 4 or 6-digit mock OTP (e.g. 1234 or 9999).');
    }
    const preset = Object.values(PRESET_ACCOUNTS).find(p => p.email.toLowerCase() === email.toLowerCase());
    const pass = preset ? preset.password : 'Password@123';
    return await login(email, pass);
  };

  const mobileOtpLogin = async (mobile: string, otp: string, challengeId?: string): Promise<User> => {
    const res = await api.loginWithOtp({ mobile, otp, challenge_id: challengeId });
    if (res.access_token) {
      setAuthToken(res.access_token);
      setTokenState(res.access_token);
    }
    setSessionNotice(null);
    setUser(res.user);
    return res.user;
  };

  const quickLogin = async (targetRole: UserRole): Promise<User> => {
    const preset = PRESET_ACCOUNTS[targetRole];
    return await login(preset.email, preset.password);
  };

  const register = async (data: any): Promise<User> => {
    const res = await api.register(data);
    if (res.access_token) {
      setAuthToken(res.access_token);
      setTokenState(res.access_token);
    }
    setSessionNotice(null);
    setUser(res.user);
    return res.user;
  };

  const logout = async () => {
    try {
      await api.logout();
    } catch {
      // Ignore network errors on logout
    } finally {
      removeAuthToken();
      setTokenState(null);
      setUser(null);
      setSessionNotice(null);
    }
  };

  const role: UserRole = user?.role || 'customer';

  return (
    <AuthContext.Provider
      value={{
        user,
        role,
        token,
        isAuthenticated: !!user,
        isLoading,
        sessionNotice,
        clearSessionNotice,
        retrySessionCheck,
        login,
        mockOtpLogin,
        mobileOtpLogin,
        quickLogin,
        register,
        logout,
        refreshUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
