// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import { AppState, BootApp } from "./BootApp";

import * as path from 'path';
import * as uuid from 'uuid';
import * as vscode from 'vscode';
import { DebugSession } from "vscode";
import { loadSymbols, removeSymbols } from "./controllers/SymbolsController";
import { JavaBackendAdapter } from "./javaRuntime/adapter";
import { ClassPathData, MainClassData } from "./types/jdtls";
import { sleep } from "./utils";

const SPRING_BOOT_JAR_PREFIXES = ['spring-boot', 'spring-beans'];
function isBootAppClasspath(cp: ClassPathData): boolean {
    if (cp.entries) {
        const entries = cp.entries;
        for (let i = 0; i < entries.length; i++) {
            const cpe = entries[i];
            const filename = path.basename(cpe.path);
            if (
                filename.endsWith('.jar') &&
                SPRING_BOOT_JAR_PREFIXES.some(prefix => filename.startsWith(prefix))
            ) {
                return true;
            }
        }
    }
    return false;
}

/** Retry timing for registering the classpath listener. */
export interface ListenerRetryTiming {
    intervalInSeconds: number;
    /** Failed tries before the user is told and the retries slow down. */
    triesBeforeReport: number;
    slowIntervalInSeconds: number;
}

const DEFAULT_RETRY_TIMING: ListenerRetryTiming = {
    intervalInSeconds: 2,
    triesBeforeReport: 10,
    slowIntervalInSeconds: 30
};

/** Converts a path or a `file:` URI to a file system path. */
function toFsPath(file: unknown): string | undefined {
    if (typeof file !== "string" || file === "") {
        return undefined;
    }
    if (!/^file:/i.test(file)) {
        return file;
    }
    try {
        return vscode.Uri.parse(file).fsPath;
    } catch {
        // A malformed URI, e.g. `file:////host/share`.
        return undefined;
    }
}

export class LocalAppManager {

    private _boot_projects: Map<string, BootApp> = new Map();
    private _bindedSessions: Map<string, DebugSession> = new Map();
    private _onDidChangeApps: vscode.EventEmitter<BootApp | undefined> = new vscode.EventEmitter<BootApp | undefined>();
    private _onDidChangeWaitingForBackend: vscode.EventEmitter<boolean> = new vscode.EventEmitter<boolean>();
    private _waitingForBackend = false;
    private _disposed = false;
    private _classpathCallback?: vscode.Disposable;

    /**
     * @param backend undefined when no Java extension is installed, so no project gets reported.
     */
    constructor(
        backend: JavaBackendAdapter | undefined,
        private retryTiming: ListenerRetryTiming = DEFAULT_RETRY_TIMING
    ) {
        if (backend === undefined) {
            return;
        }
        //We have to do something with the errors here because constructor cannot
        // be declared as `async`.
        this._startAppListSynchronisation(backend)
            .catch((error) => {
                console.error(error);
            });
    }

    /** Stops the retries and the classpath listener. */
    public dispose(): void {
        this._disposed = true;
        this._classpathCallback?.dispose();
        this._onDidChangeApps.dispose();
        this._onDidChangeWaitingForBackend.dispose();
    }

    /**
     * Fires true when the Java extension has not responded for a while, which is why
     * the app list is empty, and false once it responds.
     */
    public get onDidChangeWaitingForBackend(): vscode.Event<boolean> {
        return this._onDidChangeWaitingForBackend.event;
    }

    public get onDidChangeApps(): vscode.Event<BootApp | undefined> {
        return this._onDidChangeApps.event;
    }

    public fireDidChangeApps(element: BootApp | undefined): void {
        this._onDidChangeApps.fire(element);
    }

    public getAppList(): BootApp[] {
        return Array.from(this._boot_projects.values()).sort((a, b) => a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1);
    }

    public getAppBySession(session: DebugSession): BootApp | undefined {
        const location = Array.from(this._bindedSessions.keys()).find(key => this._bindedSessions.get(key) === session);
        if (location) {
            return this._boot_projects.get(location);
        } else {
            return undefined;
        }
    }

    public getSessionByApp(app: BootApp) :DebugSession | undefined {
        return this._bindedSessions.get(app.path);
    }

    public bindDebugSession(app: BootApp, session: DebugSession): void {
        app.activeSessionName = session.name;
        this._bindedSessions.set(app.path, session);
    }

    public getAppByMainClass(mainClass: string): BootApp | undefined {
        return this.getAppList().find(app => app.mainClasses?.find((mcd: MainClassData) => mcd.mainClass === mainClass));
    }

    /**
     * Finds the app that declares `mainClass`. If several do, `file` (path or URI of the
     * source file) picks one. Returns undefined rather than guess: the wrong app would
     * show as running and get the process of another one.
     */
    public getOnlyAppByMainClass(mainClass: unknown, file?: unknown): BootApp | undefined {
        if (typeof mainClass !== "string") {
            return undefined;
        }
        const declaring = this.getAppList().filter(app => app.mainClasses?.some(mcd => mcd.mainClass === mainClass));
        if (declaring.length === 1) {
            return declaring[0];
        }
        const filePath = toFsPath(file);
        if (filePath === undefined) {
            return undefined;
        }
        const owners = declaring.filter(app => app.mainClasses.some(mcd =>
            mcd.mainClass === mainClass && !!mcd.filePath && path.relative(mcd.filePath, filePath) === ""));
        return owners.length === 1 ? owners[0] : undefined;
    }

    public getAppByPid(pid: number | string): BootApp | undefined {
        const pidNumber = typeof pid === "number" ? pid : parseInt(pid);
        return this.getAppList().find(app => app.pid === pidNumber);
    }

    /**
     * Registers for classpath change events (from the Java extension and vmware.vscode-spring-boot extension).
     * These events are used to keep the list of boot apps in sync with the workspace projects.
     */
    private async _startAppListSynchronisation(backend: JavaBackendAdapter): Promise<void> {
        const callbackId = uuid.v4();

        // The arguments come from another extension, so check what gets stored.
        this._classpathCallback = vscode.commands.registerCommand(callbackId, (location: unknown, name: unknown, isDeleted: boolean, entries: ClassPathData) => {
            if (typeof location !== "string") {
                console.warn("Ignored a classpath event without a project location.");
                return;
            }
            const current: BootApp | undefined = this._boot_projects.get(location);
            if (!isDeleted && entries && isBootAppClasspath(entries)) {
                if (typeof name !== "string") {
                    // The app list is sorted by name, so every app needs one.
                    console.warn(`Ignored a classpath event without a project name for ${location}.`);
                    return;
                }
                if (current) {
                    const renamed = current.name !== name;
                    current.name = name;
                    current.classpath = entries;
                    if (renamed) {
                        // Symbols are requested by project name, so the old ones no longer apply,
                        // and index updates for the new name may have arrived before this rename.
                        loadSymbols([current]);
                    }
                } else {
                    const app = new BootApp(location, name, entries, AppState.INACTIVE);
                    this._boot_projects.set(location, app);
                    // Later changes to its symbols are signaled by Spring index updates.
                    loadSymbols([app]);
                }
            } else if (current) {
                this._boot_projects.delete(location);
                removeSymbols(current);
            }
            this.fireDidChangeApps(undefined);
        });

        // The Java extension may take minutes to start and import the workspace, and not
        // every backend signals when it is ready, so retry. After a while, tell the user and
        // slow down: it may never respond, e.g. when its Spring Tools integration is off.
        const { intervalInSeconds, triesBeforeReport, slowIntervalInSeconds } = this.retryTiming;
        for (let tries = 1; !this._disposed; tries++) {
            try {
                await backend.activate();
                if (this._disposed) {
                    // Disposed in the meantime, so the callback no longer exists.
                    return;
                }
                await vscode.commands.executeCommand('java.execute.workspaceCommand', 'sts.java.addClasspathListener', callbackId);
                this._setWaitingForBackend(false);
                return;
            } catch (error) {
                if (tries === triesBeforeReport) {
                    console.warn(`The classpath listener is not registered after ${tries} tries, still trying.`, error);
                    this._setWaitingForBackend(true);
                }
                await sleep((tries < triesBeforeReport ? intervalInSeconds : slowIntervalInSeconds) * 1000);
            }
        }
    }

    private _setWaitingForBackend(waiting: boolean): void {
        if (this._waitingForBackend !== waiting && !this._disposed) {
            this._waitingForBackend = waiting;
            this._onDidChangeWaitingForBackend.fire(waiting);
        }
    }
}
