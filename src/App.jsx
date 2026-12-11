import React, { Suspense } from "react";
import { Routes, Route, Navigate, useNavigate } from "react-router-dom";
import Layout from "./layouts/Layout.jsx";
import ErrorBoundary from "./components/ErrorBoundary.jsx";
import GlobalLoadingBar from "./components/GlobalLoadingBar.jsx";
import { useAuth } from "./context/authContextState.js";
import { isAdmin } from "./lib/permissions.js";
import { lazyWithRetry } from "./lib/lazyWithRetry.js";
import { useBlockingLoadingEffect } from "./lib/loadingTracker.js";

const LoginPage = lazyWithRetry(() => import("./LoginPage.jsx"), "login");
const Dashboard = lazyWithRetry(() => import("./Dashboard.jsx"), "dashboard");
const AdminPage = lazyWithRetry(() => import("./pages/AdminPage.jsx"), "admin");
const ListingDetailsPage = lazyWithRetry(() => import("./pages/ListingDetailsPage.jsx"), "details");
const SavedPage = lazyWithRetry(() => import("./pages/SavedPage.jsx"), "saved");
const NotFound = lazyWithRetry(() => import("./pages/NotFound.jsx"), "notfound");

function RouteFallback() {
  useBlockingLoadingEffect(true, "route");
  return (
    <div
      className="d-flex flex-column align-items-center justify-content-center"
      style={{
        minHeight: "100dvh",
        padding: "2rem",
        background: "var(--unimart-bg-page, #fafbfc)",
        color: "var(--unimart-text-primary, #181b20)",
        textAlign: "center"
      }}
      role="status"
      aria-live="polite"
      aria-label="Loading page"
    >
      <div
        style={{
          fontFamily: "'Playfair Display', Georgia, serif",
          fontSize: "1.6rem",
          fontWeight: 700,
          letterSpacing: "0.04em",
          color: "var(--unimart-brand, #70182c)",
          marginBottom: "0.5rem"
        }}
      >
        UNIMART
      </div>
      <div className="d-flex align-items-center gap-2 text-muted small fw-medium">
        <div
          className="spinner-border spinner-border-sm"
          style={{ color: "var(--unimart-brand, #70182c)" }}
          aria-hidden="true"
        />
        <span>Loading UNIMART...</span>
      </div>
    </div>
  );
}

function ProtectedAdminRoute({ children }) {
  const { user, loading, authStatus } = useAuth();
  if (loading || authStatus === 'loading') {
    return <RouteFallback />;
  }
  if (!isAdmin(user)) {
    return (
      <Navigate
        to="/"
        replace
        state={{ accessDeniedToast: "You don't have access to that page" }}
      />
    );
  }
  return children;
}

function ProtectedAuthRoute({ children, targetPath = "/saved" }) {
  const { user, loading, authStatus } = useAuth();
  if (loading || authStatus === 'loading') {
    return <RouteFallback />;
  }
  if (!user) {
    return (
      <Navigate
        to="/login"
        replace
        state={{ from: targetPath, saveReturnIntent: targetPath }}
      />
    );
  }
  return children;
}

function App() {
  const navigate = useNavigate();

  return (
    <ErrorBoundary>
      <GlobalLoadingBar />
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route
            path="/login"
            element={<LoginPage onGoToDashboard={() => navigate("/")} />}
          />
          <Route
            path="/register"
            element={
              <LoginPage
                initialMode="register"
                initialPage={2}
                autoOpenModal={true}
                onGoToDashboard={() => navigate("/")}
              />
            }
          />
          <Route path="/" element={<Layout />}>
            <Route index element={<Dashboard onGoToLogin={() => navigate("/login")} />} />
            <Route path="listing/:id" element={<ListingDetailsPage />} />
            <Route
              path="saved"
              element={
                <ProtectedAuthRoute targetPath="/saved">
                  <SavedPage />
                </ProtectedAuthRoute>
              }
            />
            <Route
              path="admin"
              element={
                <ProtectedAdminRoute>
                  <AdminPage />
                </ProtectedAdminRoute>
              }
            />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Routes>
      </Suspense>
    </ErrorBoundary>
  );
}

export default App;
