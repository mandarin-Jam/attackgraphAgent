import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import { App } from "./App.js";
import { logError, logWarn } from "./logs/log-store.js";
import "./styles.css";

// Bridge renderer console diagnostics into the app log. Both still print to
// devtools, but the output panel and logs/app.log now see them too.
const originalWarn = console.warn;
const originalError = console.error;
console.warn = (...args: unknown[]): void => {
  logWarn("console", args.map(String).join(" "));
  originalWarn.apply(console, args);
};
console.error = (...args: unknown[]): void => {
  logError("console", args.map(String).join(" "));
  originalError.apply(console, args);
};

const container = document.getElementById("root");
if (container === null) {
  throw new Error("缺少 #root 挂载点");
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
