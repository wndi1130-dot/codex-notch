import { contextBridge, ipcRenderer } from "electron";
import type {
  ArtifactActionResult,
  CodexNotchApi,
  InstructionResult,
  InstructionStatus,
  ModelOption,
  NotchSnapshot,
  NotchViewState,
} from "../shared/contracts";

const api: CodexNotchApi = {
  getSnapshot: () => ipcRenderer.invoke("notch:get-snapshot") as Promise<NotchSnapshot>,
  onSnapshot: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, snapshot: NotchSnapshot) => listener(snapshot);
    ipcRenderer.on("notch:snapshot", handler);
    return () => ipcRenderer.removeListener("notch:snapshot", handler);
  },
  getModels: (force = false) =>
    ipcRenderer.invoke("notch:get-models", force) as Promise<ModelOption[]>,
  sendInstruction: (request) =>
    ipcRenderer.invoke("notch:send-instruction", request) as Promise<InstructionResult>,
  onInstructionStatus: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, status: InstructionStatus) => listener(status);
    ipcRenderer.on("notch:instruction-status", handler);
    return () => ipcRenderer.removeListener("notch:instruction-status", handler);
  },
  toggleExpanded: (expanded) => ipcRenderer.invoke("notch:set-expanded", expanded) as Promise<void>,
  toggleFolded: (folded) => ipcRenderer.invoke("notch:set-folded", folded) as Promise<void>,
  onViewState: (listener) => {
    const handler = (_event: Electron.IpcRendererEvent, state: NotchViewState) => listener(state);
    ipcRenderer.on("notch:view-state", handler);
    return () => ipcRenderer.removeListener("notch:view-state", handler);
  },
  openThread: (threadId) => ipcRenderer.invoke("notch:open-thread", threadId) as Promise<void>,
  openArtifact: (filePath) =>
    ipcRenderer.invoke("notch:open-artifact", filePath) as Promise<ArtifactActionResult>,
  revealArtifact: (filePath) =>
    ipcRenderer.invoke("notch:reveal-artifact", filePath) as Promise<ArtifactActionResult>,
  quit: () => ipcRenderer.invoke("notch:quit") as Promise<void>,
};

contextBridge.exposeInMainWorld("codexNotch", api);
