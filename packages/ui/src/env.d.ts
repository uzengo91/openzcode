/// <reference types="vite/client" />

export type Unsubscribe = () => void;

export interface ElectronOpenZCodeBridge {
  invoke: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  onProjection?: (cb: (frame: unknown) => void) => Unsubscribe;
  onEvent?: (cb: (payload: unknown) => void) => Unsubscribe;
  onStatus?: (cb: (status: unknown) => void) => Unsubscribe;
  onMcpStatus?: (cb: (payload: unknown) => void) => Unsubscribe;
  onAutomationStatus?: (cb: (payload: unknown) => void) => Unsubscribe;
  onLog?: (cb: (payload: unknown) => void) => Unsubscribe;
  onTerminalData?: (cb: (payload: unknown) => void) => Unsubscribe;
  onTerminalExit?: (cb: (payload: unknown) => void) => Unsubscribe;
}

declare global {
  interface Window {
    openzcode?: ElectronOpenZCodeBridge;
  }
}
