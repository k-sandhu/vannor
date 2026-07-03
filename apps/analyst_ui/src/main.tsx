import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./i18n";
import App from "./App";
import { initAuth } from "./auth";
import { initTheme } from "./lib/theme";

// Theme before anything renders (incl. the auth-failure screen below).
initTheme();

const root = createRoot(document.getElementById("root")!);

initAuth()
  .then((authed) => {
    if (authed) {
      root.render(
        <StrictMode>
          <App />
        </StrictMode>,
      );
    }
    // if not authed, keycloak has already redirected to the login page
  })
  .catch((err) => {
    root.render(
      <div style={{ padding: 24, fontFamily: "sans-serif", color: "var(--red)" }}>
        Authentication unavailable: {String(err)}. Is Keycloak running?
      </div>,
    );
  });
