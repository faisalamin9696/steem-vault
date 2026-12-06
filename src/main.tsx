import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";

// All dependencies are evaluated before this module body runs. Freezing
// Object.prototype afterwards keeps the prototype-pollution hardening without
// breaking libraries that assign methods to their prototypes during start-up.
if (!import.meta.env.DEV) {
  try {
    Object.freeze(Object.prototype);
  } catch {
    // Hardening is best-effort.
  }
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
