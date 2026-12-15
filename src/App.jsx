import React, { Suspense, useEffect, useState } from "react";
import { Routes, Route, Navigate, useLocation, useNavigate } from "react-router-dom";
import { useSelector } from "react-redux";
import Layout from "./layouts/Layout.jsx";
import ErrorBoundary from "./components/ErrorBoundary.jsx";
import GlobalLoadingBar from "./components/GlobalLoadingBar.jsx";
import UniMartLoader from "./components/UniMartLoader.jsx";
import { useAuth } from "./context/authContextState.js";
import { selectListingsStatus } from "./store/selectors.js";
import { isAdmin } from "./lib/permissions.js";
import { lazyWithRetry } from "./lib/lazyWithRetry.js";
import { useBlockingLoadingEffect } from "./lib/loadingTracker.js";

const LoginPage = lazyWithRetry(() => import("./LoginPage.jsx"), "login");
const Dashboard = lazyWithRetry(() => import("./Dashboard.jsx"), "dashboard");
const AdminPage = lazyWithRetry(() => import("./pages/AdminPage.jsx"), "admin");
const ListingDetailsPage = lazyWithRetry(() => import("./pages/ListingDetailsPage.jsx"), "details");
const ListingDetailsModal = lazyWithRetry(() => import("./components/ListingDetailsModal.jsx"), "detailsModal");
const SavedPage = lazyWithRetry(() => import("./pages/SavedPage.jsx"), "saved");
const NotFound = lazyWithRetry(() => import("./pages/NotFound.jsx"), "notfound");

function RouteFallback() {
  useBlockingLoadingEffect(true, "route");
  return <UniMartLoader fullscreen={false} statusText="Loading view..." />;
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
  const location = useLocation();
  const { loading: authLoading, authStatus } = useAuth() || {};
  const listingsStatus = useSelector(selectListingsStatus);

  const [minElapsed, setMinElapsed] = useState(false);
  const [maxElapsed, setMaxElapsed] = useState(false);
  const [splashMounted, setSplashMounted] = useState(true);

  useEffect(() => {
    const minTimer = setTimeout(() => setMinElapsed(true), 1200);
    const maxTimer = setTimeout(() => setMaxElapsed(true), 3000);
    return () => {
      clearTimeout(minTimer);
      clearTimeout(maxTimer);
    };
  }, []);

  const authResolved = !authLoading && authStatus !== "loading";
  const isHomeRoute = location.pathname === "/";
  const listingsSettled =
    !isHomeRoute || listingsStatus === "succeeded" || listingsStatus === "failed";
  const appDataReady = authResolved && listingsSettled;
  const splashExiting = (minElapsed && appDataReady) || maxElapsed;

  useEffect(() => {
    if (!splashExiting || !splashMounted) return undefined;
    const unmountTimer = setTimeout(() => setSplashMounted(false), 400);
    return () => clearTimeout(unmountTimer);
  }, [splashExiting, splashMounted]);

  return (
    <ErrorBoundary>
      {splashMounted && (
        <UniMartLoader
          fullscreen={true}
          exiting={splashExiting}
          statusText={
            appDataReady
              ? "Welcome to UNIMART"
              : "Loading campus listings & session..."
          }
        />
      )}
      <GlobalLoadingBar />
      <Suspense fallback={<RouteFallback />}>
        <Routes location={location.state?.backgroundLocation || location}>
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
        {location.state?.backgroundLocation && (
          <Routes>
            <Route path="/listing/:id" element={<ListingDetailsModal />} />
          </Routes>
        )}
      </Suspense>
    </ErrorBoundary>
  );
}

export default App;
