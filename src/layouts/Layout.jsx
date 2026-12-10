import React from "react";
import { Outlet } from "react-router-dom";
import DemoShowcaseBanner from "../components/DemoShowcaseBanner.jsx";

function Layout() {
  return (
    <>
      <DemoShowcaseBanner />
      <Outlet />
    </>
  );
}

export default Layout;
