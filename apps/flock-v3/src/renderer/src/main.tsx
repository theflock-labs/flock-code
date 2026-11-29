import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { startStore } from "./store";
import "./styles/app.css";

startStore();
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
