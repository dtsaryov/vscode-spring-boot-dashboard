// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as vscode from "vscode";
import type { BootApp } from "../BootApp";
import { MainClassData } from "../types/jdtls";
import { IntelliJAdapter } from "./intellij";
import { RedHatAdapter } from "./redhat";
import { chooseBackend, INTELLIJ_EXTENSION_ID, REDHAT_EXTENSION_ID } from "./select";

/** Details of the launch.json that a new entry is added to. */
export interface LaunchEntryContext {
    /** Names already used by its entries. */
    takenNames: string[];
    /** The folder that `${workspaceFolder}` resolves to. */
    workspaceFolder?: vscode.Uri;
}

/**
 * What differs between the Java extensions when running a Spring Boot app:
 * the launch entry, the debug session and how to stop it.
 *
 * Other calls use `java.execute.workspaceCommand` directly: the IntelliJ extension
 * registers the same command as Red Hat Java and answers the same requests.
 */
export interface JavaBackendAdapter {
    /** Debug type of this backend's launch entries and sessions. */
    readonly debugType: string;
    /**
     * Whether an app with Actuator stays "launching" until Spring Tools reports
     * a live connection. False if the backend cannot guarantee one.
     */
    readonly waitsForLiveConnection: boolean;
    /**
     * Whether to find the app of a session by its main class when the session
     * has no project name, e.g. one started from a Run lens.
     */
    readonly matchesSessionsByMainClass: boolean;
    /** Shown when the backend returns nothing at all for the main classes of a project. */
    readonly noMainClassAnswerMessage?: string;

    /** Prepares the backend for a classpath listener. Rejects if it is not ready yet. */
    activate(): Promise<void>;
    /** Checks that a launch can start, and tells the user what is missing if not. */
    ensureCanLaunch(): Promise<boolean>;
    /** Whether `config` is a launch entry of this backend with a fixed main class. */
    supports(config: vscode.DebugConfiguration): boolean;
    /** Creates a launch entry for `mainClass`. */
    createLaunchConfiguration(mainClass: MainClassData, name: string, context: LaunchEntryContext): vscode.DebugConfiguration;
    /** The JVM arguments of `config` as one string. */
    readVmArgs(config: vscode.DebugConfiguration): string;
    /** Returns a copy of `config` with `flags` added to its JVM arguments. */
    appendVmArgs(config: vscode.DebugConfiguration, flags: string[]): vscode.DebugConfiguration;
    /** Whether the app running in `session` has Spring Boot Actuator. */
    hasActuator(session: vscode.DebugSession, app: BootApp): boolean;
    stop(session: vscode.DebugSession, app: BootApp, restart?: boolean): Promise<void>;
}

/**
 * Returns the adapter for the installed Java extension, or undefined if there is none.
 * In that case Spring Tools already offers to install one.
 */
export function selectJavaBackend(): JavaBackendAdapter | undefined {
    const backend = chooseBackend({
        redhat: vscode.extensions.getExtension(REDHAT_EXTENSION_ID) !== undefined,
        intellij: vscode.extensions.getExtension(INTELLIJ_EXTENSION_ID) !== undefined,
    });
    switch (backend) {
        case "redhat": return new RedHatAdapter();
        case "intellij": return new IntelliJAdapter();
        default: return undefined;
    }
}
