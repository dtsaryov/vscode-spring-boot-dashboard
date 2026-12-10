// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as assert from "assert";
import * as path from "path";
import * as vscode from "vscode";
import { AppState, BootApp } from "../../src/BootApp";
import { JavaBackendAdapter } from "../../src/javaRuntime/adapter";
import { IntelliJAdapter } from "../../src/javaRuntime/intellij";
import { RedHatAdapter } from "../../src/javaRuntime/redhat";
import { chooseBackend } from "../../src/javaRuntime/select";
import { LocalAppController } from "../../src/LocalAppController";
import { LocalAppManager } from "../../src/LocalAppManager";
import { MainClassData } from "../../src/types/jdtls";
import { getUrlOfBeanType } from "../../src/models/stsApi";
import { parseProcessId, sleep } from "../../src/utils";

interface DisconnectRequest {
    command: string;
    args: unknown;
}

function fakeSession(type: string, configuration: Record<string, unknown>, requests: DisconnectRequest[] = []): vscode.DebugSession {
    return {
        type,
        configuration,
        customRequest: async (command: string, args: unknown) => {
            requests.push({ command, args });
        }
    } as unknown as vscode.DebugSession;
}

function fakeApp(properties: { pid?: number; isActuatorOnClasspath?: boolean }, resets: number[] = []): BootApp {
    return { ...properties, reset: () => resets.push(1) } as unknown as BootApp;
}

/**
 * Runs `action` with the Java extension command stubbed: requests that `isAnswered` matches
 * get `answer`, everything else runs as usual (the apps of the test host keep calling it).
 */
async function withJavaCommandAnswer<T>(isAnswered: (...args: unknown[]) => boolean, answer: unknown, action: () => Promise<T>): Promise<T> {
    const originalExecuteCommand = vscode.commands.executeCommand;
    vscode.commands.executeCommand = (async (command: string, ...args: unknown[]) =>
        command === "java.execute.workspaceCommand" && isAnswered(...args)
            ? answer
            : originalExecuteCommand(command, ...args)) as typeof vscode.commands.executeCommand;
    try {
        return await action();
    } finally {
        vscode.commands.executeCommand = originalExecuteCommand;
    }
}

/**
 * Runs `action` with `process.kill` stubbed to record the process ids.
 * With `fails`, every call throws, as for a process that is gone.
 */
async function withRecordedKills(action: () => Promise<void>, fails = false): Promise<number[]> {
    const killed: number[] = [];
    const originalKill = process.kill;
    process.kill = ((pid: number) => {
        killed.push(pid);
        if (fails) {
            throw new Error("kill ESRCH");
        }
        return true;
    }) as typeof process.kill;
    try {
        await action();
    } finally {
        process.kill = originalKill;
    }
    return killed;
}

const mainClass: MainClassData = {
    mainClass: "com.example.demo.DemoApplication",
    projectName: "demo",
    filePath: "/work/demo/src/main/java/com/example/demo/DemoApplication.java"
};
const name = "Spring Boot-DemoApplication<demo>";

suite("Java backend selection", () => {
    test("Prefers Red Hat Java, then IntelliJ, then none", () => {
        assert.strictEqual(chooseBackend({ redhat: true, intellij: false }), "redhat");
        // The IntelliJ extension keeps its Spring Tools integration off next to Red Hat Java.
        assert.strictEqual(chooseBackend({ redhat: true, intellij: true }), "redhat");
        assert.strictEqual(chooseBackend({ redhat: false, intellij: true }), "intellij");
        assert.strictEqual(chooseBackend({ redhat: false, intellij: false }), "none");
    });
});

suite("Red Hat backend adapter", () => {
    const adapter: JavaBackendAdapter = new RedHatAdapter();

    test("Creates the launch entry of Debugger for Java", () => {
        assert.deepStrictEqual(adapter.createLaunchConfiguration(mainClass, name, { takenNames: [name] }), {
            type: "java",
            name,
            request: "launch",
            cwd: "${workspaceFolder}",
            mainClass: mainClass.mainClass,
            projectName: "demo",
            args: "",
            envFile: "${workspaceFolder}/.env"
        });
    });

    test("Keeps the JVM arguments as one string", () => {
        const base = { type: "java", request: "launch", name };
        assert.strictEqual(adapter.readVmArgs(base), "");
        assert.strictEqual(adapter.readVmArgs({ ...base, vmArgs: "-Da=1 -Db=2" }), "-Da=1 -Db=2");
        assert.strictEqual(adapter.readVmArgs({ ...base, vmArgs: ["-Da=1", "-Db=2"] }), "-Da=1 -Db=2");

        assert.strictEqual(adapter.appendVmArgs(base, ["-Dx=1", "-Dy=2"]).vmArgs, " -Dx=1 -Dy=2");
        assert.strictEqual(adapter.appendVmArgs({ ...base, vmArgs: "-Da=1" }, ["-Dx=1"]).vmArgs, "-Da=1 -Dx=1");
        assert.strictEqual(adapter.appendVmArgs({ ...base, vmArgs: ["-Da=1", "-Db=2"] }, []).vmArgs, "-Da=1 -Db=2");
    });

    test("Does not change the configuration it appends to", () => {
        const config = { type: "java", request: "launch", name, vmArgs: "-Da=1", env: { A: "1" } };
        const appended = adapter.appendVmArgs(config, ["-Dx=1"]);
        assert.strictEqual(config.vmArgs, "-Da=1");
        assert.deepStrictEqual(appended.env, { A: "1" });
    });

    test("Supports the java debug type only", () => {
        const config = { type: "java", request: "launch", name, mainClass: mainClass.mainClass };
        assert.strictEqual(adapter.debugType, "java");
        assert.strictEqual(adapter.supports(config), true);
        assert.strictEqual(adapter.supports({ ...config, type: "intellij_jvm" }), false);
        assert.strictEqual(adapter.supports({ ...config, mainClass: "${file}" }), false);
    });

    test("Finds Actuator on the classpath that the debugger resolved", () => {
        const app = fakeApp({ isActuatorOnClasspath: true });
        const withActuator = fakeSession("java", { classPaths: ["/repo/spring-boot-actuator-3.4.0.jar"] });
        assert.strictEqual(adapter.hasActuator(withActuator, app), true);
        assert.strictEqual(adapter.hasActuator(fakeSession("java", { classPaths: ["/repo/spring-boot-3.4.0.jar"] }), app), false);
        assert.strictEqual(adapter.hasActuator(fakeSession("java", {}), app), false);
    });

    test("Stops a Run in a terminal by its process and anything else by disconnect", async () => {
        const requests: DisconnectRequest[] = [];
        const terminalRun = fakeSession("java", { noDebug: true, console: "integratedTerminal" }, requests);
        const killed = await withRecordedKills(() => adapter.stop(terminalRun, fakeApp({ pid: 4242 })));
        assert.deepStrictEqual(killed, [4242]);
        assert.deepStrictEqual(requests, []);

        // No known process, so nothing to kill.
        await adapter.stop(terminalRun, fakeApp({}), true);
        assert.deepStrictEqual(requests, [{ command: "disconnect", args: { restart: true } }]);

        requests.length = 0;
        const debug = fakeSession("java", { noDebug: false, console: "integratedTerminal" }, requests);
        const internalRun = fakeSession("java", { noDebug: true, console: "internalConsole" }, requests);
        const killedByDisconnect = await withRecordedKills(async () => {
            await adapter.stop(debug, fakeApp({ pid: 4242 }));
            await adapter.stop(internalRun, fakeApp({ pid: 4242 }));
        });
        assert.deepStrictEqual(killedByDisconnect, []);
        assert.deepStrictEqual(requests, [
            { command: "disconnect", args: { restart: false } },
            { command: "disconnect", args: { restart: false } }
        ]);
    });
});

suite("Red Hat backend adapter, a process that is gone", () => {
    test("Resets the app when the process of a Run in a terminal cannot be signalled", async () => {
        const requests: DisconnectRequest[] = [];
        const resets: number[] = [];
        const terminalRun = fakeSession("java", { noDebug: true, console: "integratedTerminal" }, requests);
        const killed = await withRecordedKills(() => new RedHatAdapter().stop(terminalRun, fakeApp({ pid: 4242 }, resets)), true);
        assert.deepStrictEqual(killed, [4242]);
        assert.deepStrictEqual(resets, [1]);
        assert.deepStrictEqual(requests, []);
    });
});

suite("IntelliJ backend adapter", () => {
    const adapter: JavaBackendAdapter = new IntelliJAdapter();

    test("Creates an intellij_jvm launch entry with the source file and no envFile", () => {
        assert.deepStrictEqual(adapter.createLaunchConfiguration(mainClass, name, { takenNames: [] }), {
            type: "intellij_jvm",
            name,
            request: "launch",
            cwd: "${workspaceFolder}",
            mainClass: mainClass.mainClass,
            projectName: "demo",
            file: mainClass.filePath,
            args: []
        });
        const withoutFile = adapter.createLaunchConfiguration({ mainClass: "p.App", projectName: "demo", filePath: "" }, name, { takenNames: [] });
        assert.strictEqual("file" in withoutFile, false);
        assert.strictEqual("envFile" in withoutFile, false);
    });

    test("Writes the source file relative to the workspace folder of the launch.json", () => {
        const folder = path.resolve("work", "demo");
        const filePath = path.join(folder, "src", "main", "java", "p", "App.java");
        const create = (workspaceFolder?: string) => adapter.createLaunchConfiguration(
            { mainClass: "p.App", projectName: "demo", filePath },
            name,
            { takenNames: [], workspaceFolder: workspaceFolder === undefined ? undefined : vscode.Uri.file(workspaceFolder) }
        ).file;
        // launch.json is shared, so no machine-specific absolute path.
        assert.strictEqual(create(folder), "${workspaceFolder}/src/main/java/p/App.java");
        // A file outside the folder stays absolute.
        assert.strictEqual(create(path.resolve("work", "other")), filePath);
        assert.strictEqual(create(), filePath);
    });

    test("Picks a name that no other entry has", () => {
        const create = (takenNames: string[]) => adapter.createLaunchConfiguration(mainClass, name, { takenNames }).name;
        assert.strictEqual(create(["Other"]), name);
        assert.strictEqual(create([name]), `${name} (IntelliJ)`);
        assert.strictEqual(create([name, `${name} (IntelliJ)`]), `${name} (IntelliJ 2)`);
        assert.strictEqual(create([name, `${name} (IntelliJ)`, `${name} (IntelliJ 2)`]), `${name} (IntelliJ 3)`);
    });

    test("Keeps the JVM arguments as an array, one argument for each element", () => {
        const base = { type: "intellij_jvm", request: "launch", name };
        assert.strictEqual(adapter.readVmArgs(base), "");
        assert.strictEqual(adapter.readVmArgs({ ...base, vmArgs: ["-Da=1", "-Db=2"] }), "-Da=1 -Db=2");

        assert.deepStrictEqual(adapter.appendVmArgs(base, ["-Dx=1", "-Dy=2"]).vmArgs, ["-Dx=1", "-Dy=2"]);
        assert.deepStrictEqual(adapter.appendVmArgs(base, []).vmArgs, []);

        const vmArgs = ["-Da=1"];
        assert.deepStrictEqual(adapter.appendVmArgs({ ...base, vmArgs }, ["-Dx=1"]).vmArgs, ["-Da=1", "-Dx=1"]);
        assert.deepStrictEqual(vmArgs, ["-Da=1"]);
    });

    test("Supports intellij_jvm entries whose arguments are arrays", () => {
        const config = { type: "intellij_jvm", request: "launch", name, mainClass: mainClass.mainClass };
        assert.strictEqual(adapter.supports(config), true);
        assert.strictEqual(adapter.supports({ ...config, vmArgs: ["-Da=1"], args: ["--b"] }), true);
        // The server cannot launch these.
        assert.strictEqual(adapter.supports({ ...config, vmArgs: "-Da=1" }), false);
        assert.strictEqual(adapter.supports({ ...config, args: "--b" }), false);
        assert.strictEqual(adapter.supports({ ...config, vmArgs: ["-Da=1", 2] }), false);
        assert.strictEqual(adapter.supports({ ...config, type: "java" }), false);
        assert.strictEqual(adapter.supports({ ...config, request: "attach" }), false);
        assert.strictEqual(adapter.supports({ ...config, mainClass: "${file}" }), false);
        assert.strictEqual(adapter.debugType, "intellij_jvm");
    });

    test("Takes Actuator from the classpath of the app", () => {
        // The classpath of the session is ignored.
        const session = fakeSession("intellij_jvm", { classPaths: ["/repo/spring-boot-actuator-3.4.0.jar"] });
        assert.strictEqual(adapter.hasActuator(session, fakeApp({ isActuatorOnClasspath: false })), false);
        assert.strictEqual(adapter.hasActuator(fakeSession("intellij_jvm", {}), fakeApp({ isActuatorOnClasspath: true })), true);
    });

    test("Stops by disconnect in every mode and does not wait for a live connection", async () => {
        const requests: DisconnectRequest[] = [];
        const terminalRun = fakeSession("intellij_jvm", { noDebug: true, console: "integratedTerminal" }, requests);
        const debug = fakeSession("intellij_jvm", { noDebug: false }, requests);
        const killed = await withRecordedKills(async () => {
            await adapter.stop(terminalRun, fakeApp({ pid: 4242 }), true);
            await adapter.stop(debug, fakeApp({ pid: 4242 }));
        });
        assert.deepStrictEqual(killed, []);
        assert.deepStrictEqual(requests, [
            { command: "disconnect", args: { restart: false } },
            { command: "disconnect", args: { restart: false } }
        ]);
        assert.strictEqual(adapter.waitsForLiveConnection, false);
        assert.strictEqual(new RedHatAdapter().waitsForLiveConnection, true);
    });
});

suite("Session to app matching", () => {
    const fakeBootApp = (appName: string, mainClasses?: MainClassData[], activeSessionName?: string) =>
        ({ name: appName, path: `file:///work/${appName}`, mainClasses, activeSessionName }) as unknown as BootApp;
    const shared = "com.example.Application";
    const usersFile = path.resolve("work", "users", "Application.java");
    const orders = fakeBootApp("orders", [{ mainClass: shared, projectName: "orders", filePath: path.resolve("work", "orders", "Application.java") }]);
    const users = fakeBootApp("users", [{ mainClass: shared, projectName: "users", filePath: usersFile }]);
    const billing = fakeBootApp("billing", [{ mainClass: "com.example.Billing", projectName: "billing", filePath: path.resolve("work", "billing", "Billing.java") }]);
    const unresolved = fakeBootApp("unresolved");
    const context = undefined as unknown as vscode.ExtensionContext;

    let manager: LocalAppManager;
    let controller: LocalAppController;

    suiteSetup(() => {
        manager = new LocalAppManager(undefined);
        controller = new LocalAppController(manager, context, new IntelliJAdapter());
    });

    setup(() => {
        manager.getAppList = () => [billing, orders, unresolved, users];
    });

    suiteTeardown(() => manager.dispose());

    const lensSession = (configuration: Record<string, unknown>, sessionName = "Run lens") =>
        ({ ...fakeSession("intellij_jvm", configuration), name: sessionName }) as unknown as vscode.DebugSession;

    test("Matches an IntelliJ session without a project name by a main class of one app only", () => {
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: "com.example.Billing" })), billing);
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: "com.example.Unknown" })), undefined);
        assert.strictEqual(controller.findAppOfSession(lensSession({})), undefined);
        // Two apps declare the class, so no guess.
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: shared })), undefined);
    });

    test("Tells apps with the same main class apart by the source file of the session", () => {
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: shared, file: usersFile })), users);
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: shared, file: vscode.Uri.file(usersFile).toString() })), users);
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: shared, file: path.resolve("work", "else", "Application.java") })), undefined);
    });

    test("Leaves the app unclear for a source file that is no path and no valid URI", () => {
        // A malformed URI that cannot be parsed.
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: shared, file: "file:////host/share/Application.java" })), undefined);
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: shared, file: "" })), undefined);
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: shared, file: 42 })), undefined);
    });

    test("Prefers the session name and the project name over the main class", () => {
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: "com.example.Billing", projectName: "users" })), users);
        const launched = fakeBootApp("launched", [], "Spring Boot-Application<launched>");
        manager.getAppList = () => [billing, launched, users];
        const session = lensSession({ mainClass: "com.example.Billing", projectName: "users" }, "Spring Boot-Application<launched>");
        assert.strictEqual(controller.findAppOfSession(session), launched);
    });

    test("Does not take a Run lens session for the app that ran a class of that name before", () => {
        // A Run lens session is named after the class, and an app keeps its last session name.
        const ordersAfterRunLens = fakeBootApp("orders", orders.mainClasses, "Application");
        manager.getAppList = () => [billing, ordersAfterRunLens, users];
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: shared, file: usersFile }, "Application")), users);
        // Without a file the class is ambiguous, so only the name is left.
        assert.strictEqual(controller.findAppOfSession(lensSession({ mainClass: shared }, "Application")), ordersAfterRunLens);
    });

    test("Does not match a java session by its main class", () => {
        const redHat = new LocalAppController(manager, context, new RedHatAdapter());
        const javaSession = (configuration: Record<string, unknown>) =>
            ({ ...fakeSession("java", configuration), name: "Launch" }) as unknown as vscode.DebugSession;
        assert.strictEqual(redHat.findAppOfSession(javaSession({ mainClass: "com.example.Billing" })), undefined);
        assert.strictEqual(redHat.findAppOfSession(javaSession({ mainClass: "com.example.Billing", projectName: "billing" })), billing);
    });
});

suite("Process id of a debug session", () => {
    test("Takes a positive integer only", () => {
        assert.strictEqual(parseProcessId({ processId: 4242 }), 4242);
        assert.strictEqual(parseProcessId({ processId: "4242" }), 4242);
        // Zero and negative ids address process groups.
        assert.strictEqual(parseProcessId({ processId: -1 }), undefined);
        assert.strictEqual(parseProcessId({ processId: 0 }), undefined);
        assert.strictEqual(parseProcessId({ processId: 1.5 }), undefined);
        assert.strictEqual(parseProcessId({ processId: "abc" }), undefined);
        assert.strictEqual(parseProcessId({ processId: "" }), undefined);
        assert.strictEqual(parseProcessId({}), undefined);
        assert.strictEqual(parseProcessId(undefined), undefined);
        assert.strictEqual(parseProcessId(null), undefined);
    });
});

suite("Classpath listener registration", () => {
    const timing = { intervalInSeconds: 0.01, triesBeforeReport: 3, slowIntervalInSeconds: 0.01 };
    const springBootClasspath = { entries: [{ kind: "binary", path: path.resolve("repo", "spring-boot-3.4.0.jar") }] };

    /** A backend that is never ready and counts the tries. */
    function unreadyBackend(): { backend: JavaBackendAdapter; tries: () => number } {
        let tries = 0;
        const backend = new IntelliJAdapter();
        backend.activate = async () => {
            tries++;
            throw new Error("not ready");
        };
        return { backend, tries: () => tries };
    }

    /**
     * Creates a manager for `backend` and returns the id of its classpath callback command,
     * which separates its requests from those of the test host's own manager.
     */
    function managerWithCallbackId(backend: JavaBackendAdapter): { manager: LocalAppManager; callbackId: string } {
        const originalRegisterCommand = vscode.commands.registerCommand;
        let callbackId = "";
        vscode.commands.registerCommand = ((command: string, ...rest: unknown[]) => {
            callbackId = command;
            return (originalRegisterCommand as (...args: unknown[]) => vscode.Disposable)(command, ...rest);
        }) as typeof vscode.commands.registerCommand;
        try {
            return { manager: new LocalAppManager(backend, timing), callbackId };
        } finally {
            vscode.commands.registerCommand = originalRegisterCommand;
        }
    }

    test("Reports a long wait for the Java extension and stops asking when disposed", async () => {
        const { backend, tries } = unreadyBackend();
        const manager = new LocalAppManager(backend, timing);
        try {
            const waiting = await new Promise<boolean>(resolve => manager.onDidChangeWaitingForBackend(resolve));
            assert.strictEqual(waiting, true);
            assert.strictEqual(tries(), timing.triesBeforeReport);
        } finally {
            manager.dispose();
        }
        const triesAtDisposal = tries();
        await sleep(100);
        assert.strictEqual(tries(), triesAtDisposal);
    });

    test("Does not wait without a Java extension", async () => {
        const manager = new LocalAppManager(undefined, timing);
        const changes: boolean[] = [];
        manager.onDidChangeWaitingForBackend(waiting => changes.push(waiting));
        await sleep(100);
        manager.dispose();
        assert.deepStrictEqual(changes, []);
    });

    test("Does not register the listener when disposed while the Java extension gets ready", async () => {
        let ready: () => void = () => undefined;
        const backend = new IntelliJAdapter();
        backend.activate = () => new Promise<void>(resolve => {
            ready = resolve;
        });
        const { manager, callbackId } = managerWithCallbackId(backend);
        const registrations: unknown[][] = [];
        await withJavaCommandAnswer((...args) => {
            const own = args[0] === "sts.java.addClasspathListener" && args[1] === callbackId;
            if (own) {
                registrations.push(args);
            }
            return own;
        }, undefined, async () => {
            manager.dispose();
            ready();
            await sleep(50);
        });
        assert.ok(callbackId);
        assert.deepStrictEqual(registrations, []);
    });

    test("Ignores a classpath event without a project location or a project name", async () => {
        const { manager, callbackId } = managerWithCallbackId(new IntelliJAdapter());
        try {
            await withJavaCommandAnswer((...args) => args[0] === "sts.java.addClasspathListener" && args[1] === callbackId, undefined, async () => {
                // Lets the listener register, so the manager handles the events below.
                await sleep(50);
            });
            await vscode.commands.executeCommand(callbackId, undefined, "demo", false, springBootClasspath);
            await vscode.commands.executeCommand(callbackId, 42, "demo", false, springBootClasspath);
            await vscode.commands.executeCommand(callbackId, vscode.Uri.file(path.resolve("work", "demo")).toString(), undefined, false, springBootClasspath);
            await vscode.commands.executeCommand(callbackId, vscode.Uri.file(path.resolve("work", "demo")).toString(), 42, false, springBootClasspath);
            assert.deepStrictEqual(manager.getAppList(), []);
        } finally {
            manager.dispose();
        }
    });
});

suite("Answers of the Java extension", () => {
    const appPath = vscode.Uri.file(path.resolve("work", "demo")).toString();
    const context = undefined as unknown as vscode.ExtensionContext;
    const fakeBootApp = (answered: boolean) => ({
        name: "demo",
        path: appPath,
        classpath: { entries: [] },
        mainClasses: [],
        mainClassesAnswered: answered,
        getMainClasses: async () => []
    }) as unknown as BootApp;

    async function warningsOfRun(backend: JavaBackendAdapter, app: BootApp): Promise<string[]> {
        const manager = new LocalAppManager(undefined);
        manager.getAppList = () => [app];
        const warnings: string[] = [];
        const originalShowWarningMessage = vscode.window.showWarningMessage;
        vscode.window.showWarningMessage = (async (message: string) => {
            warnings.push(message);
            return undefined;
        }) as typeof vscode.window.showWarningMessage;
        try {
            await new LocalAppController(manager, context, backend).runBootApp(app);
        } finally {
            vscode.window.showWarningMessage = originalShowWarningMessage;
            manager.dispose();
        }
        return warnings;
    }

    test("Tells no answer about the main classes from an answer without one", async () => {
        const answerOf = (answer: unknown) => withJavaCommandAnswer(
            (...args) => args[0] === "vscode.java.resolveMainClass" && args[1] === appPath,
            answer,
            async () => {
                const app = new BootApp(appPath, "demo", { entries: [] }, AppState.INACTIVE);
                return { mainClasses: await app.getMainClasses(), answered: app.mainClassesAnswered };
            }
        );
        // Older IntelliJ extension versions answer null.
        assert.deepStrictEqual(await answerOf(null), { mainClasses: [], answered: false });
        assert.deepStrictEqual(await answerOf([]), { mainClasses: [], answered: true });
        assert.deepStrictEqual(await answerOf([mainClass]), { mainClasses: [mainClass], answered: true });
        // Entries without a main class are dropped.
        assert.deepStrictEqual(await answerOf([null, {}, { mainClass: "" }, mainClass]), { mainClasses: [mainClass], answered: true });
    });

    test("Asks for an update of the IntelliJ extension that reports no main classes at all", async () => {
        const backend = new IntelliJAdapter();
        assert.deepStrictEqual(await warningsOfRun(backend, fakeBootApp(false)), [backend.noMainClassAnswerMessage]);
        // An empty answer means the project has no main class.
        assert.deepStrictEqual(await warningsOfRun(backend, fakeBootApp(true)), ["No main class is found."]);
    });

    test("Takes a link to the source of a bean only from a text answer", async () => {
        const linkOf = (answer: unknown) => withJavaCommandAnswer(
            (...args) => args[0] === "sts.java.javadocHoverLink",
            answer,
            () => getUrlOfBeanType("com.example.demo.DemoBean")
        );
        assert.strictEqual(await linkOf("file:///work/demo/DemoBean.java#12"), "file:///work/demo/DemoBean.java#12");
        assert.strictEqual(await linkOf(null), undefined);
        assert.strictEqual(await linkOf(""), undefined);
        // E.g. a location object, which another request returns.
        assert.strictEqual(await linkOf({ uri: "file:///work/demo/DemoBean.java" }), undefined);
    });
});
