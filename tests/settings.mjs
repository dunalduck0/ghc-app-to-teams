import { parseSettings } from "../policy.mjs";

export const settings = parseSettings(JSON.stringify({
    environmentId: "00000000-0000-0000-0000-000000000000",
    owner: "example-owner",
    repositories: true,
    project: {
        sessionId: "11111111-1111-1111-1111-111111111111",
        directory: "X:\\example\\project",
        name: "demo",
    },
}));
