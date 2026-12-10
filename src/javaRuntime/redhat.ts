// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as vscode from "vscode";
import type { BootApp } from "../BootApp";
import { ExtensionAPI } from "../types/javaExtensionApi";
import { MainClassData } from "../types/jdtls";
import { isActuatorJarFile, isConcreteJavaLaunchConfiguration } from "../utils";
import type { JavaBackendAdapter } from "./adapter";
import { JAVA_DEBUG_EXTENSION_ID, REDHAT_EXTENSION_ID } from "./select";

/** Language Support for Java by Red Hat, with Debugger for Java. */
export class RedHatAdapter implements JavaBackendAdapter {
    public readonly debugType = "java";
    public readonly waitsForLiveConnection = true;
    // Debugger for Java keeps the project name in the session.
    public readonly matchesSessionsByMainClass = false;

    public async activate(): Promise<void> {
        const javaExtApi: ExtensionAPI = await vscode.extensions.getExtension(REDHAT_EXTENSION_ID)?.activate();
        await javaExtApi?.serverReady?.(); // add '?' for compatibility with old versions.
    }

    public async ensureCanLaunch(): Promise<boolean> {
        if (vscode.extensions.getExtension(JAVA_DEBUG_EXTENSION_ID)) {
            return true;
        }
        const INSTALL = "Install";
        const choice = await vscode.window.showErrorMessage("Debugger for Java is required to run a Spring Boot app. Install it, or enable it when it is installed.", INSTALL);
        if (choice === INSTALL) {
            await vscode.commands.executeCommand("workbench.extensions.installExtension", JAVA_DEBUG_EXTENSION_ID);
        }
        return false;
    }

    public supports(config: vscode.DebugConfiguration): boolean {
        return isConcreteJavaLaunchConfiguration(config);
    }

    public createLaunchConfiguration(mainClass: MainClassData, name: string): vscode.DebugConfiguration {
        return {
            type: this.debugType,
            name,
            request: "launch",
            cwd: "${workspaceFolder}",
            mainClass: mainClass.mainClass,
            projectName: mainClass.projectName,
            args: "",
            envFile: "${workspaceFolder}/.env"
        };
    }

    public readVmArgs(config: vscode.DebugConfiguration): string {
        if (!config.vmArgs) {
            return "";
        }
        return config.vmArgs instanceof Array ? config.vmArgs.join(" ") : config.vmArgs;
    }

    public appendVmArgs(config: vscode.DebugConfiguration, flags: string[]): vscode.DebugConfiguration {
        return { ...config, vmArgs: this.readVmArgs(config) + flags.map(flag => ` ${flag}`).join("") };
    }

    public hasActuator(session: vscode.DebugSession): boolean {
        // Debugger for Java resolves the classpath into the session configuration.
        const classPaths = session.configuration.classPaths;
        return Array.isArray(classPaths) && !!classPaths.find(isActuatorJarFile);
    }

    public async stop(session: vscode.DebugSession, app: BootApp, restart?: boolean): Promise<void> {
        if (isRunInTerminal(session) && app.pid) {
            // kill corresponding process launched in terminal
            try {
                process.kill(app.pid);
            } catch (error) {
                console.log(error);
                app.reset();
            }
        } else {
            await session.customRequest("disconnect", { restart: !!restart });
        }
    }
}

function isRunInTerminal(session: vscode.DebugSession) {
    return session.configuration.noDebug === true && session.configuration.console !== "internalConsole";
}
