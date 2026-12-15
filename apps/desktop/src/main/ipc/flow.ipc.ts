import { ipcMain, BrowserWindow } from 'electron';
import { FlowCommand, FlowRunOptions, IPC_CHANNELS } from '@everest/core';
import {
    createFlow, getAllFlows, updateFlow, deleteFlow, runFlow, controlFlow, compareWithBaseline, acceptBaseline, FlowUpdate,
} from '../services/flow-service';

const broadcast = (channel: string, payload: unknown) =>
    BrowserWindow.getAllWindows().forEach(w => w.webContents.send(channel, payload));

export function registerFlowHandlers(): void {
    ipcMain.handle(IPC_CHANNELS.FLOWS_GET_ALL, async () => getAllFlows());

    ipcMain.handle(IPC_CHANNELS.FLOWS_CREATE, async (_event, name: string) => createFlow(name));

    ipcMain.handle(IPC_CHANNELS.FLOWS_UPDATE, async (_event, flow: FlowUpdate) => updateFlow(flow));

    ipcMain.handle(IPC_CHANNELS.FLOWS_DELETE, async (_event, id: string) => deleteFlow(id));

    ipcMain.handle(IPC_CHANNELS.FLOWS_RUN, async (_event, flowId: string, options: FlowRunOptions) =>
        runFlow(flowId, options, {
            onStep: event => broadcast(IPC_CHANNELS.FLOWS_STEP_RESULT, event),
            onState: status => broadcast(IPC_CHANNELS.FLOWS_STATE, status),
        }));

    ipcMain.handle(IPC_CHANNELS.FLOWS_CONTROL, async (_event, flowId: string, command: FlowCommand) =>
        controlFlow(flowId, command));

    ipcMain.handle(IPC_CHANNELS.FLOWS_COMPARE, async (_event, flowId: string, runId?: string) =>
        compareWithBaseline(flowId, runId));

    ipcMain.handle(IPC_CHANNELS.FLOWS_ACCEPT_BASELINE, async (_event, flowId: string, runId?: string) =>
        acceptBaseline(flowId, runId));
}
