export declare const legacyAgentResetEntry: Readonly<{
    disabled: true;
}>;
export declare const descriptor: {
    target: "opencode";
    skillsDir: string;
    agentsDir: string;
    ext: string;
    configPath: string;
    mcpMerge: true;
    preservesServerSettings: false;
    reportsInvalidTimeout: true;
    acceptsMcpReference: false;
    agentResets: true;
    agentResetAddress: {
        path: string;
        key: string;
    };
};
