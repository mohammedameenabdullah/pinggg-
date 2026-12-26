import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { ThemeProvider } from "./design-system";
import { setPhone, type Phone } from "./lib/phone";
import "./index.css";

/** Shows the app. The Android app passes what the phone can do; a browser has nothing to pass. */
export function start(phone: Phone | null = null): void {
  setPhone(phone);
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <ThemeProvider>
        <App />
      </ThemeProvider>
    </React.StrictMode>,
  );
}
