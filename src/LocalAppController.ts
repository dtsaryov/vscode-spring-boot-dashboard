// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import { findJvm } from "@pivotal-tools/jvm-launch-utils";
import { ChildProcess } from "child_process";
import * as path from "path";
import * as vscode from "vscode";
import { AppState, BootApp } from "./BootApp";
import { JavaBackendAdapter } from "./javaRuntime/adapter";
import { LocalAppManager } from "./LocalAppManager";
import { MainClassData } from "./types/jdtls";
import { constructOpenUrl, excludeTestMainClasses, readAll } from "./utils";

import getPort = require("get-port");
import { sendInfo } from "vscode-extension-telemetry-wrapper";
import { dashboard } from "./global";

export class LocalAppController {

    constructor(
        private manager: LocalAppManager,
        private context: vscode.ExtensionContext,
        private backend: JavaBackendAdapter
    ) { }

    public getAppList(): BootApp[] {
        return this.manager.getAppList();
    }

    public async runBootApps(debug?: boolean) {
        const appList = this.getAppList();
        if (appList.length === 1 && appList[0].state !== AppState.RUNNING) {
            this.runBootApp(appList[0], debug);
        } else {
            const appsToRun = await vscode.window.showQuickPick(
                appList.filter(app => app.state !== AppState.RUNNING).map(app => ({ label: app.name, path: app.path })), /** items */
                { canPickMany: true, placeHolder: `Select apps to ${debug ? "debug" : "run"}.` } /** options */
            );
            if (appsToRun !== undefined) {
                const appPaths = appsToRun.map(elem => elem.path);
                // Check once, so the user gets one message instead of one per app.
                if (appPaths.length > 0 && !await this.backend.ensureCanLaunch()) {
                    return;
                }
                await Promise.all(appList.filter(app => appPaths.indexOf(app.path) > -1).map(app => this._launchBootApp(app, debug)));
            }
        }
    }

    public async runBootApp(app: BootApp, debug?: boolean, profile?: string): Promise<void> {
        if (!await this.backend.ensureCanLaunch()) {
            return;
        }
        await this._launchBootApp(app, debug, profile);
    }

    private async _launchBootApp(app: BootApp, debug?: boolean, profile?: string): Promise<void> {
        const mainClasData = await vscode.window.withProgress(
            { location: vscode.ProgressLocation.Window, title: `Resolving main classes for ${app.name}...` },
            async () => {
                try {
                    await app.getMainClasses();
                } catch (error) {
                    // The Java extension is not ready, e.g. still importing the project.
                    console.error(`Failed to resolve the main classes of ${app.name}.`, error);
                    vscode.window.showWarningMessage(`The main classes of ${app.name} cannot be resolved yet. Try again once the Java extension has loaded the project.`);
                    return undefined;
                }
                const mainClassList = await this._getMainClassCandidates(app);

                if (mainClassList && mainClassList instanceof Array && mainClassList.length > 0) {
                    return mainClassList.length === 1 ? mainClassList[0] :
                        await vscode.window.showQuickPick(mainClassList.map(x => Object.assign({ label: x.mainClass }, x)), { placeHolder: `Specify the main class for ${app.name}` });
                }
                return null;
            }
        );
        if (mainClasData === null) {
            const noAnswerMessage = app.mainClassesAnswered ? undefined : this.backend.noMainClassAnswerMessage;
            vscode.window.showWarningMessage(noAnswerMessage ?? "No main class is found.");
            return;
        }
        if (mainClasData === undefined) {
            return;
        }

        const appResource = await this._getAppResource(app);
        const configResource = mainClasData.filePath ? vscode.Uri.file(mainClasData.filePath) : appResource;
        let targetConfig = this._getLaunchConfig(mainClasData, configResource);
        if (!targetConfig) {
            targetConfig = await this._createNewLaunchConfig(mainClasData, configResource);
        }
        app.activeSessionName = targetConfig.name;

        // Scope the runtime configuration without changing the launch.json entry.
        targetConfig = await withJmxFlags({
            ...targetConfig,
            projectName: targetConfig.projectName ?? app.name,
        }, this.backend);
        app.jmxPort = parseJMXPort(this.backend.readVmArgs(targetConfig));

        let launchConfig: vscode.DebugConfiguration = Object.assign({}, targetConfig, {
            noDebug: !debug,
            cwd: appResource.fsPath,
        });
        if (profile) {
            launchConfig = this.backend.appendVmArgs(launchConfig, [`-Dspring.profiles.active=${profile}`]);
        }

        await vscode.debug.startDebugging(
            vscode.workspace.getWorkspaceFolder(appResource),
            launchConfig
        );
    }

    public async runAppWithProfile(app: BootApp, debug?: boolean) {
        const sourceFolders = app.classpath.entries.filter(cpe => cpe.kind === "source").map(cpe => cpe.path);
        const profilePattern = /^(application|bootstrap)-(.*)\.(properties|yml|yaml)$/;
        const detectedProfiles = new Set<string>();
        const foldersToCheck = [...sourceFolders];

        // Add config folders which might contain bootstrap files
        for (const sf of sourceFolders) {
            const configFolder = path.join(sf, 'config');
            foldersToCheck.push(configFolder);
        }

        for (const folder of foldersToCheck) {
            try {
                const uri = vscode.Uri.file(folder);
                const entries = await vscode.workspace.fs.readDirectory(uri);
                const files = entries.filter(f => f[1] === vscode.FileType.File);
                for (const f of files) {
                    const res = profilePattern.exec(f[0]);
                    if (res !== null) {
                        const matchedProfile = res[2]; // Group 2 contains the actual profile name
                        detectedProfiles.add(matchedProfile);
                    }
                }
            } catch (error) {
                console.log(error);
            }
        }
        const selectedProfiles = await vscode.window.showQuickPick(Array.from(detectedProfiles), {
            ignoreFocusOut: true,
            canPickMany: true,
            title: "Select Active Profiles",
            placeHolder: "will add -Dspring.profiles.active=profile1,profile2... to VMArgs"
        });
        if (selectedProfiles !== undefined) {
            const profileArgs = selectedProfiles.join(",");
            await this.runBootApp(app, debug, profileArgs);
        }
    }


    /** Finds the app running in `session`, even if the session is not bound to it yet. */
    public findAppOfSession(session: vscode.DebugSession): BootApp | undefined {
        const apps = this.manager.getAppList();
        const configuration = session.configuration;
        const bound = this.manager.getAppBySession(session);
        if (bound) {
            return bound;
        }
        // exact match
        const byName = () => apps.find(app => app.activeSessionName === session.name);
        if (this.backend.matchesSessionsByMainClass && configuration.projectName === undefined) {
            // Not launched by the dashboard, e.g. a Run lens of the IntelliJ extension.
            // Match by main class first: the session name is only the class name,
            // and another app may still hold it from an earlier run.
            return this.manager.getOnlyAppByMainClass(configuration.mainClass, configuration.file) ?? byName();
        }
        // workaround if not launched from dashboard, where `activeSessionName` is not set
        // See https://github.com/microsoft/vscode-spring-boot-dashboard/issues/177
        return byName() ?? apps.find(app => app.name === configuration.projectName);
    }

    public onDidStartBootApp(session: vscode.DebugSession): void {
        const app = this.findAppOfSession(session);

        if (app) {
            this.manager.bindDebugSession(app, session);
            if (this.backend.hasActuator(session, app)) {
                // actuator enabled: wait live connection to update running state,
                // unless the backend cannot guarantee one.
                this._setState(app, this.backend.waitsForLiveConnection ? AppState.LAUNCHING : AppState.RUNNING);
                sendInfo("", { name: "onDidStartBootApp", withActuator: "true" });
            } else {
                // actuator absent: no live connection, set project as 'running' immediately.
                this._setState(app, AppState.RUNNING);
                // Guide to enable actuator
                this.showActuatorGuideIfNecessary(app);
                sendInfo("", { name: "onDidStartBootApp", withActuator: "false" });
            }
        }
    }

    public async stopBootApps() {
        const appList = this.getAppList();
        if (appList.length === 1 && appList[0].state !== AppState.INACTIVE) {
            this.stopBootApp(appList[0]);
        } else {
            const appsToStop = await vscode.window.showQuickPick(
                appList.filter(app => app.state !== AppState.INACTIVE).map(app => ({ label: app.name, path: app.path })), /** items */
                { canPickMany: true, placeHolder: "Select apps to stop." } /** options */
            );
            if (appsToStop !== undefined) {
                const appPaths = appsToStop.map(elem => elem.path);
                await Promise.all(appList.filter(app => appPaths.indexOf(app.path) > -1).map(app => this.stopBootApp(app)));
            }
        }
    }

    public async stopBootApp(app: BootApp, restart?: boolean): Promise<void> {
        // TODO: How to send a shutdown signal to the app instead of killing the process directly?
        const session: vscode.DebugSession | undefined = this.manager.getSessionByApp(app);
        if (session) {
            await this.backend.stop(session, app, restart);
        }
    }

    public onDidStopBootApp(session: vscode.DebugSession): void {
        const app = this.manager.getAppBySession(session);
        if (app) {
            this._setState(app, AppState.INACTIVE);
        }
    }

    private async getOpenUrlFromJMX(app: BootApp) {
        if (!app.jmxPort) {
            return undefined;
        }

        const jvm = await findJvm();
        if (!jvm) {
            return undefined;
        }

        const jmxurl = `service:jmx:rmi:///jndi/rmi://localhost:${app.jmxPort}/jmxrmi`;
        const javaProcess = jvm.jarLaunch(
            path.resolve(this.context.extensionPath, "lib", "java-extension.jar"),
            [
                "-Djmxurl=" + jmxurl
            ]
        );
        const stdout = javaProcess.stdout ? await readAll(javaProcess.stdout) : null;

        let port: number | undefined = undefined;
        let contextPath: string | undefined = undefined;

        READ_JMX_EXTENSION_RESPONSE: {
            if (stdout !== null) {
                let jmxExtensionResponse;

                try {
                    jmxExtensionResponse = JSON.parse(stdout);
                } catch (ex) {
                    console.log(ex);
                    break READ_JMX_EXTENSION_RESPONSE;
                }

                if (jmxExtensionResponse['local.server.port'] !== null && typeof jmxExtensionResponse['local.server.port'] === 'number') {
                    port = jmxExtensionResponse['local.server.port'];
                }

                if (jmxExtensionResponse['server.servlet.context-path'] !== null) {
                    contextPath = jmxExtensionResponse['server.servlet.context-path'];
                }

                if (jmxExtensionResponse['status'] !== null && jmxExtensionResponse['status'] === "failure") {
                    this._printJavaProcessError(javaProcess);
                }
            }
        }

        if (contextPath === undefined) {
            contextPath = ""; //if no context path is defined then fallback to root path
        }

        return port ? constructOpenUrl(contextPath, port) : undefined;
    }

    public async openBootApp(app: BootApp): Promise<void> {
        let openUrl: string | undefined;
        if (app.contextPath !== undefined && app.port !== undefined) {
            openUrl = constructOpenUrl(app.contextPath, app.port);
        } else {
            openUrl = await this.getOpenUrlFromJMX(app);
        }

        if (openUrl !== undefined) {
            const openWithExternalBrowser: boolean = vscode.workspace.getConfiguration("spring.dashboard").get("openWith") === "external";
            const browserCommand: string = openWithExternalBrowser ? "vscode.open" : "simpleBrowser.api.open";

            let uri = vscode.Uri.parse(openUrl);
            uri = await vscode.env.asExternalUri(uri); // Enables Remote envs like Codespaces
            vscode.commands.executeCommand(browserCommand, uri);
        } else {
            vscode.window.showErrorMessage("Couldn't determine port app is running on");
        }
    }

    private async _printJavaProcessError(javaProcess: ChildProcess) {
        if (javaProcess.stderr) {
            const err = await readAll(javaProcess.stderr);
            console.log(err);
        }
    }

    private _setState(app: BootApp, state: AppState): void {
        app.state = state;
        this.manager.fireDidChangeApps(app);
        dashboard.beansProvider.refresh(app);
        dashboard.mappingsProvider.refresh(app);
    }

    private _getLaunchConfig(mainClasData: MainClassData, configResource: vscode.Uri) {
        const launchConfigurations: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("launch", configResource);
        const rawConfigs: vscode.DebugConfiguration[] = launchConfigurations.configurations;
        return rawConfigs.find(conf => this.backend.supports(conf) && conf.mainClass === mainClasData.mainClass && conf.projectName === mainClasData.projectName);
    }

    private async _getMainClassCandidates(app: BootApp): Promise<MainClassData[]> {
        const mainClasses = await app.getMainClasses();
        const launchableMainClasses = await excludeTestMainClasses(mainClasses, app.classpath);
        // Prefer launch.json entries so deduplication preserves their configuration identity.
        const candidates = [
            ...await this._getLaunchMainClasses(app),
            ...launchableMainClasses,
        ];
        const seen = new Set<string>();

        return (candidates.length > 0 ? candidates : mainClasses).filter(candidate => {
            const key = `${candidate.mainClass}|${candidate.projectName ?? app.name}`;
            if (seen.has(key)) {
                return false;
            }
            seen.add(key);
            return true;
        });
    }

    private async _getAppResource(app: BootApp): Promise<vscode.Uri> {
        const projectUri = vscode.Uri.parse(app.path);
        if (vscode.workspace.getWorkspaceFolder(projectUri)) {
            return projectUri;
        }

        // Invisible projects live in JDT LS storage and link sources from the opened folder.
        const sourceEntries = app.classpath.entries
            .filter(entry => entry.kind === "source" && entry.isOwn !== false);
        let folders = sourceEntries
            .map(entry => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(entry.path)))
            .filter((folder): folder is vscode.WorkspaceFolder => folder !== undefined);
        if (folders.length === 0) {
            folders = (app.mainClasses ?? [])
                .filter(candidate => candidate.projectName === undefined || candidate.projectName === app.name)
                .map(candidate => candidate.filePath ?
                    vscode.workspace.getWorkspaceFolder(vscode.Uri.file(candidate.filePath)) : undefined)
                .filter((folder): folder is vscode.WorkspaceFolder => folder !== undefined);
        }
        if (folders.length === 0 && sourceEntries.length > 0) {
            // Older Spring Tools versions report logical paths for linked source folders.
            const sourcePathsKey = "org.eclipse.jdt.ls.core.sourcePaths";
            const settings = await vscode.commands.executeCommand<Record<string, string[]>>(
                "java.execute.workspaceCommand", "java.project.getSettings", app.path, [sourcePathsKey]
            );
            folders = (settings?.[sourcePathsKey] ?? [])
                .map(sourcePath => vscode.workspace.getWorkspaceFolder(vscode.Uri.file(sourcePath)))
                .filter((folder): folder is vscode.WorkspaceFolder => folder !== undefined);
        }
        const uniqueFolders = new Set(folders.map(folder => folder.uri.toString()));
        return uniqueFolders.size === 1 ? folders[0].uri : projectUri;
    }

    private async _getLaunchMainClasses(app: BootApp): Promise<MainClassData[]> {
        const configResource = await this._getAppResource(app);
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(configResource);
        const launch = vscode.workspace.getConfiguration("launch", configResource);
        const configurations = launch.get<vscode.DebugConfiguration[]>("configurations", []);
        const folderScoped = launch.inspect<vscode.DebugConfiguration[]>("configurations")?.workspaceFolderValue !== undefined;
        const apps = this.manager.getAppList();
        const appFolders = workspaceFolder === undefined ? [] : await Promise.all(
            apps.map(async candidate => {
                if (candidate === app) {
                    return workspaceFolder;
                }
                try {
                    return vscode.workspace.getWorkspaceFolder(await this._getAppResource(candidate));
                } catch (error) {
                    console.error(`Failed to resolve workspace ownership for ${candidate.name}.`, error);
                    return undefined;
                }
            })
        );
        const appsInScope = apps.filter((_, index) => {
            const folder = appFolders[index];
            return folder !== undefined &&
                (!folderScoped || folder.uri.toString() === workspaceFolder?.uri.toString());
        });
        const includeUnscoped = appFolders.every(folder => folder !== undefined) &&
            appsInScope.length === 1 && appsInScope[0] === app;

        return configurations
            .filter(config =>
                this.backend.supports(config) &&
                (config.projectName === app.name ||
                    (config.projectName === undefined && includeUnscoped))
            )
            .map(config => ({
                filePath: configResource.fsPath,
                mainClass: config.mainClass,
                projectName: config.projectName,
            }));
    }

    private _constructLaunchConfigName(mainClass: string, projectName?: string) {
        const prefix = "Spring Boot-";
        let name = prefix + mainClass.substring(mainClass.lastIndexOf(".") + 1);
        if (projectName !== undefined) {
            name += `<${projectName}>`;
        }
        return name;
    }

    private async _createNewLaunchConfig(mainClasData: MainClassData, configResource: vscode.Uri): Promise<vscode.DebugConfiguration> {
        const launchConfigurations: vscode.WorkspaceConfiguration = vscode.workspace.getConfiguration("launch", configResource);
        const configs: vscode.DebugConfiguration[] = launchConfigurations.configurations;
        const newConfig = this.backend.createLaunchConfiguration(
            mainClasData,
            this._constructLaunchConfigName(mainClasData.mainClass, mainClasData.projectName),
            {
                takenNames: configs.map(config => config.name),
                // The folder whose launch.json gets the entry.
                workspaceFolder: vscode.workspace.getWorkspaceFolder(configResource)?.uri
            }
        );
        configs.push(newConfig);
        await launchConfigurations.update("configurations", configs, vscode.ConfigurationTarget.WorkspaceFolder);
        return newConfig;
    }

    private showActuatorGuideIfNecessary(app: BootApp) {
        const command = "spring.promptToEnableActuator";
        const key = "LastTimeSeenActuatorGuide";

        const lastMonth = new Date();
        lastMonth.setMonth(lastMonth.getMonth() - 1);

        const lastTimeSeen: number = this.context.globalState.get(key) ?? 0;
        if (new Date(lastTimeSeen) < lastMonth) {
            this.context.globalState.update(key, Date.now());
            vscode.commands.executeCommand(command, app, true /* asNotification */);
        }
    }

}

/**
 * Returns a copy of `debugConfiguration` with the JVM flags that Spring Tools and the
 * dashboard need to reach the app over JMX. Flags that are already set are skipped.
 */
async function withJmxFlags(debugConfiguration: vscode.DebugConfiguration, backend: JavaBackendAdapter): Promise<vscode.DebugConfiguration> {
    const vmArgs = backend.readVmArgs(debugConfiguration);
    // Each flag is `probe + value`, added only if the configured arguments do not contain the probe.
    const defaults: Array<[probe: string, value: string | (() => Promise<string>)]> = [
        ["-Dcom.sun.management.jmxremote", ""],
        // Lazy: a free port is looked up only when none is configured.
        ["-Dcom.sun.management.jmxremote.port", async () => `=${await getPort()}`],
        ["-Dcom.sun.management.jmxremote.authenticate=", "false"],
        ["-Dcom.sun.management.jmxremote.ssl=", "false"],
        ["-Dspring.jmx.enabled=", "true"],
        ["-Djava.rmi.server.hostname=", "localhost"],
        ["-Dspring.application.admin.enabled=", "true"],
        ["-Dspring.boot.project.name=", `${debugConfiguration.projectName}`],
    ];

    const flags: string[] = [];
    for (const [probe, value] of defaults) {
        if (vmArgs.indexOf(probe) < 0) {
            flags.push(probe + (typeof value === "string" ? value : await value()));
        }
    }
    return backend.appendVmArgs(debugConfiguration, flags);
}

function parseJMXPort(vmArgs: string): number | undefined {
    const matched = vmArgs.match(/-Dcom\.sun\.management\.jmxremote\.port=\d+/);
    if (matched) {
        const port = matched[0].substring("-Dcom.sun.management.jmxremote.port=".length);
        return parseInt(port);
    }
    return undefined;
}
