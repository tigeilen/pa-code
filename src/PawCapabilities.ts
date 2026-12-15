export type PawCapabilityId = 'health' | 'discovery' | 'content' | 'databases' | 'useradmin';

export interface PawCapabilityStatus {
    supported: boolean;
    status?: number;
    message?: string;
}

export type PawCapabilityMatrix = Record<PawCapabilityId, PawCapabilityStatus>;

export const EMPTY_PAW_CAPABILITIES: PawCapabilityMatrix = {
    health: { supported: false },
    discovery: { supported: false },
    content: { supported: false },
    databases: { supported: false },
    useradmin: { supported: false }
};
