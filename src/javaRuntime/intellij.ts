// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as path from "path";
import * as vscode from "vscode";
import type { BootApp } from "../BootApp";
import { MainClassData } from "../types/jdtls";
import { isConcreteLaunchConfiguration, isInFolder } from "../utils";
import type { JavaBackendAdapter, LaunchEntryContext } from "./adapter";

/** Java and Kotlin by IntelliJ IDEA. Launches with its own `intellij_jvm` debug type. */
export class IntelliJAdapter implements JavaBackendAdapter {
    public readonly debugType = "intellij_jvm";
    // A live connection is not guaranteed for an `intellij_jvm` launch, so do not wait for one.
    public readonly waitsForLiveConnection = false;
    // A Run lens starts a session without a project name.
    public readonly matchesSessionsByMainClass = true;
    // Older versions cannot resolve main classes and return nothing.
    public readonly noMainClassAnswerMessage =
        "Java and Kotlin by IntelliJ IDEA did not report the main classes of this project. Update the extension: an older version cannot run an app from Spring Boot Dashboard.";

    public async activate(): Promise<void> {
        // Nothing to wait on: `java.execute.workspaceCommand` appears once the server runs,
        // and the caller retries until then.
    }

    public async ensureCanLaunch(): Promise<boolean> {
        return true;
    }

    public supports(config: vscode.DebugConfiguration): boolean {
        // The launch fails if `vmArgs` or `args` is a single string.
        return isConcreteLaunchConfiguration(config, this.debugType) &&
            isOptionalStringArray(config.vmArgs) &&
            isOptionalStringArray(config.args);
    }

    public createLaunchConfiguration(mainClass: MainClassData, name: string, context: LaunchEntryContext): vscode.DebugConfiguration {
        return {
            type: this.debugType,
            name: freeName(name, context.takenNames),
            request: "launch",
            cwd: "${workspaceFolder}",
            mainClass: mainClass.mainClass,
            // Not read by the server. The dashboard uses it to find the entry of an app.
            projectName: mainClass.projectName,
            // Tells the server which module to run when several declare the class.
            ...(mainClass.filePath ? { file: portablePath(mainClass.filePath, context.workspaceFolder) } : {}),
            // No default `envFile`: a missing file cancels the launch.
            args: []
        };
    }

    public readVmArgs(config: vscode.DebugConfiguration): string {
        return vmArgsOf(config).join(" ");
    }

    public appendVmArgs(config: vscode.DebugConfiguration, flags: string[]): vscode.DebugConfiguration {
        return { ...config, vmArgs: [...vmArgsOf(config), ...flags] };
    }

    public hasActuator(_session: vscode.DebugSession, app: BootApp): boolean {
        // The session has no resolved classpath.
        return app.isActuatorOnClasspath;
    }

    public async stop(session: vscode.DebugSession): Promise<void> {
        // The server owns the process in every mode, including Run in a terminal,
        // and ignores the restart flag.
        await session.customRequest("disconnect", { restart: false });
    }
}

function vmArgsOf(config: vscode.DebugConfiguration): string[] {
    return Array.isArray(config.vmArgs) ? config.vmArgs : [];
}

function isOptionalStringArray(value: unknown): boolean {
    return value === undefined || (Array.isArray(value) && value.every(element => typeof element === "string"));
}

/**
 * Makes a path inside the workspace folder relative to it: launch.json is shared,
 * and an absolute path only works on this machine.
 */
function portablePath(filePath: string, workspaceFolder: vscode.Uri | undefined): string {
    if (workspaceFolder === undefined || !isInFolder(filePath, workspaceFolder.fsPath)) {
        return filePath;
    }
    const relative = path.relative(workspaceFolder.fsPath, filePath).split(path.sep).join("/");
    return `\${workspaceFolder}/${relative}`;
}

/**
 * Returns `name`, or a variant of it if another entry (usually a `java` one) already
 * has it. Entries with the same name look identical in the Run and Debug view.
 */
function freeName(name: string, takenNames: string[]): string {
    if (!takenNames.includes(name)) {
        return name;
    }
    for (let index = 1; ; index++) {
        const candidate = `${name} (IntelliJ${index === 1 ? "" : ` ${index}`})`;
        if (!takenNames.includes(candidate)) {
            return candidate;
        }
    }
}
