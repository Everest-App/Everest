import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '@everest/core';
import {
    getAllHistory,
    searchHistory,
    deleteHistoryEntry,
    clearAllHistory,
} from '../services/history-service';
import { deleteAllRuns } from '../services/run-service';

export function registerHistoryHandlers(): void {
    ipcMain.handle(IPC_CHANNELS.HISTORY_GET_ALL, async () => {
        return getAllHistory();
    });

    ipcMain.handle(IPC_CHANNELS.HISTORY_SEARCH, async (_event, query: string) => {
        return searchHistory(query);
    });

    ipcMain.handle(IPC_CHANNELS.HISTORY_DELETE, async (_event, id: string) => {
        deleteHistoryEntry(id);
    });

    ipcMain.handle(IPC_CHANNELS.HISTORY_CLEAR, async () => {
        clearAllHistory();
        // Stored runs have no UI of their own yet
        deleteAllRuns();
    });
}
