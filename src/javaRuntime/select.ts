// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

export const REDHAT_EXTENSION_ID = "redhat.java";
export const INTELLIJ_EXTENSION_ID = "JetBrains.intellij-server";
export const JAVA_DEBUG_EXTENSION_ID = "vscjava.vscode-java-debug";

/**
 * Picks the Java extension that serves the dashboard.
 *
 * Red Hat Java wins when both are enabled, because the IntelliJ extension
 * keeps its Spring Tools integration off in that case.
 */
export function chooseBackend(enabled: { redhat: boolean; intellij: boolean }): "redhat" | "intellij" | "none" {
    if (enabled.redhat) {
        return "redhat";
    }
    if (enabled.intellij) {
        return "intellij";
    }
    return "none";
}
