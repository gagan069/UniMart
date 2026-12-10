import React, { lazy, Suspense } from "react";
import { Routes, Route, Navigate, useNavigate } from "react-router-dom";
import Layout from "./layouts/Layout.jsx";
import ErrorBoundary from "./components/ErrorBoundary.jsx";
import { useAuth } from "./context/authContextState.js";
import { isAdmin } from "./lib/permissions.js";

const LoginPage = lazy(() => import("./LoginPage.jsx"));
const Dashboard = lazy(() => import("./Dashboard.jsx"));
const AdminPage = lazy(() => import("./pages/AdminPage.jsx"));
const ListingDetailsPage = lazy(() => import("./pages/ListingDetailsPage.jsx"));
const SavedPage = lazy(() => import("./pages/SavedPage.jsx"));
const NotFound = lazy(() => import("./pages/NotFound.jsx"));

function RouteFallback() {
  return (
    <div
      className="d-flex align-items-center justify-content-center"
      style={{ minHeight: "60vh", padding: "2rem" }}
      role="status"
      aria-live="polite"
      aria-label="Loading page"
    >
      <div className="d-flex align-items-center gap-2 text-muted small fw-medium">
        <div
          className="spinner-border spinner-border-sm"
          style={{ color: "var(--unimart-maroon, #70182c)" }}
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
