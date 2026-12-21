import { useState } from "react";
import { Outlet } from "react-router-dom";
import { useAuth } from "../../context/AuthContext";
import { useTenant } from "../../context/TenantContext";
import { useUiPreferencesContext } from "../../context/UiPreferencesContext";
import { Sidebar } from "../navigation/Sidebar";
import { Topbar } from "../navigation/Topbar";

export function AppShell() {
  const [mobileOpen, setMobileOpen] = useState(false);
  const { preferences, setPreferences } = useUiPreferencesContext();
  const { user } = useAuth();
  const { contextVersion } = useTenant();
  // Every routed page is remounted when the Company context changes. Page-local
  // state (filters applied over fetched rows, optimistic overrides, open forms,
  // in-flight replies) belongs to the Company it was created under and must
  // never be shown against another Company's data (review finding F01).
  const companyKey = `${user?.activeCompany.id ?? "none"}:${contextVersion}`;
  return (
    <div className={`app-shell ${preferences.collapsed ? "collapsed" : ""} ${mobileOpen ? "mobile-open" : ""}`}>
      <Sidebar
        mobileOpen={mobileOpen}
        onCloseMobile={() => setMobileOpen(false)}
        preferences={preferences}
        onPreferencesChange={setPreferences}
      />
      <div className="application-area">
        <Topbar
          onOpenMobile={() => setMobileOpen(true)}
          preferences={preferences}
        />
        <main id="page-content" key={companyKey} data-company-key={companyKey}>
          <Outlet />
        </main>
      </div>
    </div>
  );
}
