export declare const projectSettingsPath = ".claude/settings.local.json";
export declare const descriptor: {
    target: "claude";
    skillsDir: string;
    agentsDir: string;
    ext: string;
    configPath: string;
    mcpMerge: true;
    preservesServerSettings: true;
    reportsInvalidTimeout: false;
    acceptsMcpReference: false;
    agentResets: false;
    hooks: {
        path: string;
        preferences: true;
        registration: true;
    };
};
