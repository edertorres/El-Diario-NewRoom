/** Cliente de la administración de usuarios (`preview-service`: /users, /users/{email}, /users/audit; solo admin). */
import { request, type Me, type UserRole, type UserStatus } from './pagesApi';

export interface AppUser extends Omit<Me, 'status' | 'admins'> {
    status: UserStatus;
    created_at: number;
    approved_at: number | null;
    approved_by: string | null;
    last_access: number | null;
}
export interface AuditEntry { id: number; at: number; actor: string; target: string; field: string; old: string | null; new: string | null }
export interface UserPatch { role?: UserRole; status?: UserStatus; sections?: string[] }

export interface AddUsersResult { created: AppUser[]; existing: string[]; invalid: string[] }

export const usersApi = {
    /** Alta por el admin: `emails` ya separados; el servidor normaliza, valida y descarta duplicados. */
    async add(emails: string[], role: UserRole, sections: string[]): Promise<AddUsersResult> {
        return (await request('POST', '/users', { json: { emails, role, sections } })).json();
    },
    async remove(email: string): Promise<void> {
        await request('DELETE', `/users/${encodeURIComponent(email)}`);
    },
    async list(status?: UserStatus): Promise<{ users: AppUser[]; pending: number }> {
        return (await request('GET', `/users${status ? `?status=${status}` : ''}`)).json();
    },
    async patch(email: string, body: UserPatch): Promise<AppUser> {
        return (await request('PATCH', `/users/${encodeURIComponent(email)}`, { json: body })).json();
    },
    async audit(limit = 200): Promise<AuditEntry[]> {
        return (await request('GET', `/users/audit?limit=${limit}`)).json().then((r: { audit: AuditEntry[] }) => r.audit);
    },
};
