"use client";

import { createContext, useCallback, useContext } from "react";

interface ToastOptions {
  type?: "success" | "error" | "info" | "warning";
  title?: string;
  message?: string;
}

const ToastContext = createContext<{ toast: (opts: ToastOptions) => void }>({
  toast: () => {},
});

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const toast = useCallback((opts: ToastOptions) => {
    // Simple alert-based toast for standalone agent frontend
    if (opts.type === "error") {
      console.error(`[${opts.title}] ${opts.message}`);
    } else {
      console.log(`[${opts.title}] ${opts.message}`);
    }
  }, []);

  return (
    <ToastContext.Provider value={{ toast }}>{children}</ToastContext.Provider>
  );
}

export function useToast() {
  return useContext(ToastContext);
}
