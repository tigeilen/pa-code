import { PawRestMethod } from './TM1Service';

export type PawFeatureRisk = 'read' | 'write' | 'destructive';
export type PawParameterType = 'text' | 'number' | 'boolean' | 'select';

export interface PawFeatureParameter {
    name: string;
    label: string;
    type?: PawParameterType;
    required?: boolean;
    placeholder?: string;
    defaultValue?: string | number | boolean;
    options?: string[];
}

export interface PawFeatureOperation {
    id: string;
    group: string;
    title: string;
    description: string;
    method: PawRestMethod;
    path: string;
    risk: PawFeatureRisk;
    parameters?: PawFeatureParameter[];
    bodyTemplate?: unknown;
    contentType?: string;
    accept?: string;
    responseType?: 'json' | 'text' | 'arraybuffer';
    minimumVersion?: string;
    note?: string;
}

export interface PawFeatureGroup {
    id: string;
    title: string;
    icon: string;
    description: string;
}

export const PAW_FEATURE_GROUPS: PawFeatureGroup[] = [
    { id: 'setup', title: 'Connection Guide', icon: 'book', description: 'OAuth prerequisites and a step-by-step PAW REST setup checklist.' },
    { id: 'overview', title: 'Overview & Health', icon: 'pulse', description: 'Connection status, PAW health and endpoint availability.' },
    { id: 'databases', title: 'Databases & Backups', icon: 'database', description: 'Inspect and operate PAW-managed databases, TM1 12 provisioning and backups.' },
    { id: 'content', title: 'Content & Permissions', icon: 'folder-library', description: 'Browse Workspace assets, inspect content, manage permissions and run bulk operations.' },
    { id: 'users', title: 'Users', icon: 'account', description: 'User lifecycle, roles, state, memberships, environments and CSV transfer.' },
    { id: 'groups', title: 'Groups', icon: 'organization', description: 'Group lifecycle and membership management.' },
    { id: 'administration', title: 'Environment Administration', icon: 'settings-gear', description: 'Available roles, environments and quota information.' },
    { id: 'advanced', title: 'Advanced API Explorer', icon: 'terminal', description: 'Call another documented same-origin /api/v1 endpoint.' }
];

const p = (name: string, label: string, required = true, placeholder = ''): PawFeatureParameter => ({ name, label, required, placeholder });

export const PAW_FEATURE_OPERATIONS: PawFeatureOperation[] = [
    { id: 'ping', group: 'overview', title: 'Ping PAW', description: 'Tests whether the configured Workspace endpoint is reachable.', method: 'GET', path: '/api/v1/Ping', risk: 'read', minimumVersion: 'PAW 2.1.21 / 3.1.8+' },
    { id: 'health', group: 'overview', title: 'PAW health response', description: 'Returns the generic PAW health response. Its schema depends on the installed PAW release.', method: 'GET', path: '/api/v1/health', risk: 'read', note: 'Use this as a reachability indicator, not as a detailed monitoring contract.' },
    { id: 'tm1Servers', group: 'overview', title: 'TM1 server discovery', description: 'Lists TM1 databases exposed through this PAW environment.', method: 'GET', path: '/api/v1/tm1/Servers', risk: 'read' },
    { id: 'contentTypes', group: 'overview', title: 'Content capabilities', description: 'Lists asset types supported by this PAW release.', method: 'GET', path: '/api/v1/content/assettypes', risk: 'read', minimumVersion: 'PAW 2.1.21 / 3.1.8+' },

    { id: 'databases', group: 'databases', title: 'List managed databases', description: 'Returns PAW-managed databases and their current state.', method: 'GET', path: '/api/v1/databases', risk: 'read', minimumVersion: 'PAW 2.1.24 / 3.1.11+' },
    { id: 'databaseStart', group: 'databases', title: 'Start database', description: 'Starts a stopped database.', method: 'POST', path: "/api/v1/databases/servers('{databaseName}')/start", risk: 'write', parameters: [p('databaseName', 'Database name', true, 'Planning Sample')] },
    { id: 'databaseStop', group: 'databases', title: 'Stop database', description: 'Performs an orderly database shutdown.', method: 'POST', path: "/api/v1/databases/servers('{databaseName}')/stop", risk: 'destructive', parameters: [p('databaseName', 'Database name')] },
    { id: 'databaseRestart', group: 'databases', title: 'Restart database', description: 'Stops and starts the database and temporarily interrupts clients.', method: 'POST', path: "/api/v1/databases/servers('{databaseName}')/restart", risk: 'destructive', parameters: [p('databaseName', 'Database name')] },
    { id: 'databaseForceStop', group: 'databases', title: 'Force-stop database process', description: 'Terminates the database process when an orderly stop is not possible.', method: 'POST', path: "/api/v1/databases/servers('{databaseName}')/endProcess", risk: 'destructive', parameters: [p('databaseName', 'Database name')], note: 'Advanced recovery action. Unsaved server work can be lost.' },
    { id: 'databaseCreate', group: 'databases', title: 'Provision TM1 12 database', description: 'Creates a TM1 12 database with replica, memory, storage and backup settings.', method: 'POST', path: '/api/v1/databases/v12db', risk: 'write', minimumVersion: 'PAW 2.1.24 / 3.1.11+ with TM1 12', bodyTemplate: { name: 'NewDatabase', replicas: 1, resources: { replica: { memory: { requests: '2Gi', limits: '4Gi' } }, storage: { size: '20Gi' } }, autoBackupOptOut: false, schedule: '' } },
    { id: 'databaseDelete', group: 'databases', title: 'Delete TM1 12 database', description: 'Permanently deletes a TM1 12 database.', method: 'DELETE', path: "/api/v1/databases/v12db('{databaseName}')", risk: 'destructive', parameters: [p('databaseName', 'Database name')], minimumVersion: 'TM1 12' },
    { id: 'backupCreate', group: 'databases', title: 'Create manual backup', description: 'Creates a manual backup for a TM1 12 database.', method: 'POST', path: "/api/v1/databases/v12db('{databaseName}')/backup", risk: 'write', parameters: [p('databaseName', 'Database name')], bodyTemplate: { url: 'manual-backup.tgz' } },
    { id: 'backupsAuto', group: 'databases', title: 'List automatic backups', description: 'Lists automatic backup files.', method: 'GET', path: "/api/v1/databases/v12db('{databaseName}')/backups/AUTO", risk: 'read', parameters: [p('databaseName', 'Database name')] },
    { id: 'backupsManual', group: 'databases', title: 'List manual backups', description: 'Lists manual backup files.', method: 'GET', path: "/api/v1/databases/v12db('{databaseName}')/backups/MANUAL", risk: 'read', parameters: [p('databaseName', 'Database name')] },
    { id: 'backupDownload', group: 'databases', title: 'Download backup', description: 'Retrieves a backup file. Use Save response after the request.', method: 'GET', path: "/api/v1/databases/v12db('{databaseName}')/backups('{backupType}')/files('{fileName}')", risk: 'read', parameters: [p('databaseName', 'Database name'), { ...p('backupType', 'Backup type'), type: 'select', options: ['AUTO', 'MANUAL'], defaultValue: 'MANUAL' }, p('fileName', 'File name')], accept: 'application/octet-stream', responseType: 'arraybuffer' },
    { id: 'backupDelete', group: 'databases', title: 'Delete backup', description: 'Permanently deletes a backup file.', method: 'DELETE', path: "/api/v1/databases/v12db('{databaseName}')/backups('{backupType}')/files('{fileName}')", risk: 'destructive', parameters: [p('databaseName', 'Database name'), { ...p('backupType', 'Backup type'), type: 'select', options: ['AUTO', 'MANUAL'], defaultValue: 'MANUAL' }, p('fileName', 'File name')] },

    { id: 'contentShared', group: 'content', title: 'Browse shared content', description: 'Lists assets in the Shared root.', method: 'GET', path: "/api/v1/content/assets(path='shared')/assets", risk: 'read', minimumVersion: 'PAW 2.1.21 / 3.1.8+' },
    { id: 'contentPersonal', group: 'content', title: 'Browse personal content', description: 'Lists assets owned by the signed-in user.', method: 'GET', path: "/api/v1/content/assets(path='personal')/assets", risk: 'read' },
    { id: 'contentUsers', group: 'content', title: 'Browse user content', description: 'Lists user content roots visible to the signed-in administrator.', method: 'GET', path: "/api/v1/content/assets(path='users')/assets", risk: 'read' },
    { id: 'assetChildren', group: 'content', title: 'Open asset or folder', description: 'Lists child assets below an asset ID.', method: 'GET', path: "/api/v1/content/assets('{assetId}')/assets", risk: 'read', parameters: [p('assetId', 'Asset ID')] },
    { id: 'assetContent', group: 'content', title: 'Inspect or export asset content', description: 'Returns the underlying book, view, dashboard or folder payload.', method: 'GET', path: "/api/v1/content/assets('{assetId}')/content", risk: 'read', parameters: [p('assetId', 'Asset ID')] },
    { id: 'assetTypes', group: 'content', title: 'List asset types', description: 'Lists asset types supported by the installed PAW release.', method: 'GET', path: '/api/v1/content/assettypes', risk: 'read' },
    { id: 'assetCreate', group: 'content', title: 'Create or import shared asset', description: 'Creates an asset in Shared content. The payload depends on its asset type.', method: 'POST', path: "/api/v1/content/assets(path='shared')/assets", risk: 'write', bodyTemplate: { name: 'New asset', type: 'folder', content: {} }, note: 'Use a payload exported from a compatible PAW release for complex books and dashboards.' },
    { id: 'assetDelete', group: 'content', title: 'Delete asset', description: 'Permanently deletes one Workspace asset.', method: 'DELETE', path: "/api/v1/content/assets('{assetId}')", risk: 'destructive', parameters: [p('assetId', 'Asset ID')] },
    { id: 'assetPermissions', group: 'content', title: 'View explicit permissions', description: 'Returns permissions assigned directly to an asset.', method: 'GET', path: "/api/v1/content/assets('{assetId}')/permissions", risk: 'read', parameters: [p('assetId', 'Asset ID')] },
    { id: 'assetEffectivePermissions', group: 'content', title: 'View effective permissions', description: 'Returns inherited and directly assigned permissions.', method: 'GET', path: "/api/v1/content/assets('{assetId}')/effectivepermissions", risk: 'read', parameters: [p('assetId', 'Asset ID')] },
    { id: 'assetSetPermissions', group: 'content', title: 'Replace asset permissions', description: 'Replaces the explicit ACL for an asset.', method: 'PUT', path: "/api/v1/content/assets('{assetId}')/permissions", risk: 'write', parameters: [p('assetId', 'Asset ID')], bodyTemplate: { inherit: true, permissions: [{ permissions: ['list', 'open'], group: { id: 'group-id' } }] }, note: 'Requires Full Control. Review the complete ACL before saving.' },
    { id: 'contentAclUsers', group: 'content', title: 'List permission users', description: 'Lists users available to the Content permission picker.', method: 'GET', path: '/api/v1/content/users', risk: 'read' },
    { id: 'contentAclUser', group: 'content', title: 'Permission user details', description: 'Returns one Content ACL principal.', method: 'GET', path: "/api/v1/content/users('{principalId}')", risk: 'read', parameters: [p('principalId', 'User ID')] },
    { id: 'contentAclGroups', group: 'content', title: 'List permission groups', description: 'Lists groups available to the Content permission picker.', method: 'GET', path: '/api/v1/content/groups', risk: 'read' },
    { id: 'contentAclGroup', group: 'content', title: 'Permission group details', description: 'Returns one Content ACL group.', method: 'GET', path: "/api/v1/content/groups('{principalId}')", risk: 'read', parameters: [p('principalId', 'Group ID')] },
    { id: 'contentCopy', group: 'content', title: 'Copy assets', description: 'Copies one or more assets to another folder.', method: 'POST', path: '/api/v1/content/bulkcopy?target={targetId}&conflictResolution={conflictResolution}', risk: 'write', parameters: [p('targetId', 'Target folder ID'), { ...p('conflictResolution', 'Conflict strategy'), type: 'select', options: ['NONE', 'OVERWRITE', 'RENAME'], defaultValue: 'NONE' }], bodyTemplate: { source: ['asset-id'] } },
    { id: 'contentMove', group: 'content', title: 'Move assets', description: 'Moves assets and can overwrite or rename conflicts.', method: 'POST', path: '/api/v1/content/bulkmove?target={targetId}&conflictResolution={conflictResolution}', risk: 'destructive', parameters: [p('targetId', 'Target folder ID'), { ...p('conflictResolution', 'Conflict strategy'), type: 'select', options: ['NONE', 'OVERWRITE', 'RENAME'], defaultValue: 'NONE' }], bodyTemplate: { source: ['asset-id'] } },
    { id: 'contentBulkDelete', group: 'content', title: 'Delete multiple assets', description: 'Permanently deletes all listed assets.', method: 'POST', path: '/api/v1/content/bulkdelete', risk: 'destructive', bodyTemplate: { assets: ['asset-id'] } },
    { id: 'contentBulkPermissions', group: 'content', title: 'Set permissions on multiple assets', description: 'Updates ACLs for multiple assets, optionally recursively.', method: 'POST', path: '/api/v1/content/bulkpermissions?recursive={recursive}', risk: 'destructive', parameters: [{ name: 'recursive', label: 'Apply recursively', type: 'boolean', defaultValue: false }], bodyTemplate: { assets: ['asset-id'], inherit: true, permissions: [{ permissions: ['list', 'open'], groups: ['group-id'], users: [] }] } },

    { id: 'users', group: 'users', title: 'List users', description: 'Returns users with server-side paging, sorting and filtering support.', method: 'GET', path: '/api/v1/useradmin/users', risk: 'read', minimumVersion: 'PAW 2.1.25 / 3.1.12+' },
    { id: 'userDetails', group: 'users', title: 'User details', description: 'Returns one user record.', method: 'GET', path: '/api/v1/useradmin/users/{userId}', risk: 'read', parameters: [p('userId', 'User ID')] },
    { id: 'userCreate', group: 'users', title: 'Create user', description: 'Creates a PAW user.', method: 'POST', path: '/api/v1/useradmin/users', risk: 'write', bodyTemplate: { firstName: '', lastName: '', email: '', role: '', loginId: '', displayName: '' } },
    { id: 'userUpdate', group: 'users', title: 'Edit user', description: 'Partially updates one user.', method: 'PATCH', path: '/api/v1/useradmin/users/{userId}', risk: 'write', parameters: [p('userId', 'User ID')], bodyTemplate: { displayName: '', firstName: '', lastName: '', email: '' } },
    { id: 'userDelete', group: 'users', title: 'Delete user', description: 'Deletes one user and can affect memberships and environment access.', method: 'DELETE', path: '/api/v1/useradmin/users/{userId}', risk: 'destructive', parameters: [p('userId', 'User ID')] },
    { id: 'usersDelete', group: 'users', title: 'Delete multiple users', description: 'Deletes every user ID in the payload.', method: 'DELETE', path: '/api/v1/useradmin/users', risk: 'destructive', bodyTemplate: { users: ['user-id'] } },
    { id: 'userGroups', group: 'users', title: 'User group memberships', description: 'Lists groups containing the selected user.', method: 'GET', path: '/api/v1/useradmin/users/{userId}/groups', risk: 'read', parameters: [p('userId', 'User ID')] },
    { id: 'userEnvironments', group: 'users', title: 'User environments', description: 'Lists environments assigned to the selected user.', method: 'GET', path: '/api/v1/useradmin/users/{userId}/environments', risk: 'read', parameters: [p('userId', 'User ID')] },
    { id: 'userProfile', group: 'users', title: 'User profile', description: 'Returns extended profile information.', method: 'GET', path: '/api/v1/useradmin/users/{userId}/profile', risk: 'read', parameters: [p('userId', 'User ID')] },
    { id: 'userRoles', group: 'users', title: 'User roles', description: 'Lists role assignments for the selected user.', method: 'GET', path: '/api/v1/useradmin/users/{userId}/roles', risk: 'read', parameters: [p('userId', 'User ID')] },
    { id: 'usersRole', group: 'users', title: 'Change roles for users', description: 'Assigns the selected Workspace role to multiple users.', method: 'PATCH', path: '/api/v1/useradmin/users/role', risk: 'write', bodyTemplate: { users: ['user-id'], waRole: { roleName: '', roleId: '', label: '', source: '' } } },
    { id: 'usersState', group: 'users', title: 'Activate or deactivate users', description: 'Changes the account state for multiple users.', method: 'PATCH', path: '/api/v1/useradmin/users/state', risk: 'destructive', bodyTemplate: { users: ['user-id'], userState: 'ACTIVE' } },
    { id: 'usersExport', group: 'users', title: 'Export users as CSV', description: 'Returns the user export as CSV. Use Save response to write it to disk.', method: 'GET', path: '/api/v1/useradmin/users/bulk', risk: 'read', accept: 'text/csv' },
    { id: 'usersImport', group: 'users', title: 'Import users from CSV', description: 'Imports user rows from CSV pasted into the request body.', method: 'POST', path: '/api/v1/useradmin/users/bulk', risk: 'write', contentType: 'application/csv', accept: 'application/json', bodyTemplate: 'firstName,lastName,email,loginId,displayName\nAda,Lovelace,ada@example.com,ada@example.com,Ada Lovelace' },

    { id: 'groups', group: 'groups', title: 'List groups', description: 'Returns PAW administration groups.', method: 'GET', path: '/api/v1/useradmin/groups', risk: 'read', minimumVersion: 'PAW 2.1.25 / 3.1.12+' },
    { id: 'groupDetails', group: 'groups', title: 'Group details', description: 'Returns one group.', method: 'GET', path: '/api/v1/useradmin/groups/{groupId}', risk: 'read', parameters: [p('groupId', 'Group ID')] },
    { id: 'groupCreate', group: 'groups', title: 'Create group', description: 'Creates a group and optionally assigns initial users.', method: 'POST', path: '/api/v1/useradmin/groups', risk: 'write', bodyTemplate: { displayName: '', description: '', roleName: '', users: [{ id: '', loginId: '' }] } },
    { id: 'groupUpdate', group: 'groups', title: 'Edit group', description: 'Partially updates group properties.', method: 'PATCH', path: '/api/v1/useradmin/groups/{groupId}', risk: 'write', parameters: [p('groupId', 'Group ID')], bodyTemplate: { displayName: '', description: '', roleName: '' } },
    { id: 'groupReplace', group: 'groups', title: 'Replace complete group', description: 'Replaces the full group representation.', method: 'PUT', path: '/api/v1/useradmin/groups/{groupId}', risk: 'write', parameters: [p('groupId', 'Group ID')], bodyTemplate: { displayName: '', description: '', roleName: '', users: [] } },
    { id: 'groupDelete', group: 'groups', title: 'Delete group', description: 'Deletes one group.', method: 'DELETE', path: '/api/v1/useradmin/groups/{groupId}', risk: 'destructive', parameters: [p('groupId', 'Group ID')] },
    { id: 'groupsDelete', group: 'groups', title: 'Delete multiple groups', description: 'Deletes all group IDs in the request.', method: 'DELETE', path: '/api/v1/useradmin/groups', risk: 'destructive', bodyTemplate: { groups: ['group-id'] } },
    { id: 'groupUsers', group: 'groups', title: 'List group members', description: 'Returns users assigned to a group.', method: 'GET', path: '/api/v1/useradmin/groups/{groupId}/users', risk: 'read', parameters: [p('groupId', 'Group ID')] },
    { id: 'groupUserAdd', group: 'groups', title: 'Add group member', description: 'Adds one user to a group.', method: 'POST', path: '/api/v1/useradmin/groups/{groupId}/users', risk: 'write', parameters: [p('groupId', 'Group ID')], bodyTemplate: { id: 'user-id', loginId: 'user@example.com' } },
    { id: 'groupUserRemove', group: 'groups', title: 'Remove group member', description: 'Removes one user from a group.', method: 'DELETE', path: '/api/v1/useradmin/groups/{groupId}/users/{userId}', risk: 'write', parameters: [p('groupId', 'Group ID'), p('userId', 'User ID')] },
    { id: 'groupsExport', group: 'groups', title: 'Export groups as CSV', description: 'Returns groups as CSV. Use Save response to write it to disk.', method: 'GET', path: '/api/v1/useradmin/groups/bulk', risk: 'read', accept: 'text/csv' },

    { id: 'adminEnvironments', group: 'administration', title: 'List environments', description: 'Lists environments available to user administration.', method: 'GET', path: '/api/v1/useradmin/environments', risk: 'read' },
    { id: 'adminRoles', group: 'administration', title: 'List available roles', description: 'Returns roles that can be assigned to users and groups.', method: 'GET', path: '/api/v1/useradmin/roles', risk: 'read' },
    { id: 'adminQuota', group: 'administration', title: 'Show environment quota', description: 'Returns user or environment quota information.', method: 'GET', path: '/api/v1/useradmin/quota', risk: 'read' },
    { id: 'adminCopyUsers', group: 'administration', title: 'Copy users to environment', description: 'Copies users from source tenants into a destination environment.', method: 'POST', path: '/api/v1/useradmin/environments', risk: 'write', bodyTemplate: { destEnvironmentId: '', users: [{ srcTenantId: '', srcUserId: '', loginId: '' }] } },
    { id: 'adminRemoveUsers', group: 'administration', title: 'Remove users from environment', description: 'Removes listed users from a destination environment.', method: 'DELETE', path: '/api/v1/useradmin/environments/users', risk: 'destructive', bodyTemplate: { destEnvironmentId: '', users: [{ userId: '', email: '', loginId: '' }] } }
];

export function getPawFeatureOperation(id: string): PawFeatureOperation | undefined {
    return PAW_FEATURE_OPERATIONS.find(operation => operation.id === id);
}

export function resolvePawFeaturePath(operation: PawFeatureOperation, values: Record<string, unknown>): string {
    return operation.path.replace(/\{([A-Za-z0-9_]+)\}/g, (_match, name: string) => {
        const parameter = operation.parameters?.find(item => item.name === name);
        const value = values[name] ?? parameter?.defaultValue;
        if ((value === undefined || value === null || value === '') && parameter?.required !== false) {
            throw new Error(`${parameter?.label || name} is required.`);
        }
        return encodeURIComponent(String(value ?? '')).replace(/'/g, '%27');
    });
}
