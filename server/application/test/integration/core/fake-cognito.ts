/**
 * In-memory Cognito for the Platform Core integration specs (CORE-0.B01).
 *
 * Identity builds `CognitoIdentityProviderClient` inline in several services,
 * so the fake intercepts `CognitoIdentityProviderClient.prototype.send` rather
 * than needing injection. It implements the admin commands identity and the
 * tenant-lifecycle functions use; any other command throws, so a test never
 * passes by silently skipping a Cognito call.
 */
import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';

export interface FakeCognitoUser {
  username: string;
  sub: string;
  enabled: boolean;
  status: 'FORCE_CHANGE_PASSWORD' | 'CONFIRMED';
  attributes: Record<string, string>;
  groups: Set<string>;
  globalSignOuts: number;
}

type Attr = { Name?: string; Value?: string };

export class FakeCognito {
  readonly users = new Map<string, FakeCognitoUser>();
  readonly calls: string[] = [];
  private seq = 0;
  private spy?: jest.SpyInstance;

  /** Usernames an invitation was resent to (`MessageAction: 'RESEND'`, CORE-8.B04). */
  readonly resends: string[] = [];

  /** Groups created with CreateGroup (CORE-7.B01: createUser ensures the tenant group). */
  readonly groupNames = new Set<string>();

  install(): this {
    this.spy = jest
      .spyOn(CognitoIdentityProviderClient.prototype, 'send')
      .mockImplementation((async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) =>
        this.handle(cmd.constructor.name, cmd.input)) as never);
    return this;
  }

  restore(): void {
    this.spy?.mockRestore();
  }

  /** Seed a user directly (e.g. one that already exists in another tenant). */
  addUser(username: string, attributes: Record<string, string> = {}, opts: Partial<Pick<FakeCognitoUser, 'enabled' | 'status' | 'sub'>> = {}): FakeCognitoUser {
    const sub = opts.sub ?? attributes.sub ?? `00000000-0000-4000-8000-${String(++this.seq).padStart(12, '0')}`;
    const user: FakeCognitoUser = {
      username,
      sub,
      enabled: opts.enabled ?? true,
      status: opts.status ?? 'FORCE_CHANGE_PASSWORD',
      attributes: { ...attributes, sub },
      groups: new Set(),
      globalSignOuts: 0,
    };
    this.users.set(username, user);
    return user;
  }

  private find(username: unknown): FakeCognitoUser {
    const u = this.users.get(String(username));
    if (!u) throw Object.assign(new Error('User does not exist.'), { name: 'UserNotFoundException' });
    return u;
  }

  private toAttrs(u: FakeCognitoUser): Attr[] {
    return Object.entries(u.attributes).map(([Name, Value]) => ({ Name, Value }));
  }

  private toUserType(u: FakeCognitoUser) {
    return { Username: u.username, Enabled: u.enabled, UserStatus: u.status, Attributes: this.toAttrs(u) };
  }

  private handle(name: string, input: Record<string, unknown>): unknown {
    this.calls.push(name);
    switch (name) {
      case 'AdminCreateUserCommand': {
        const username = String(input.Username);
        if (input.MessageAction === 'RESEND') {
          const existing = this.find(username);
          this.resends.push(username);
          return { User: this.toUserType(existing) };
        }
        if (this.users.has(username)) throw Object.assign(new Error('User account already exists'), { name: 'UsernameExistsException' });
        const attrs: Record<string, string> = {};
        for (const a of (input.UserAttributes as Attr[]) ?? []) if (a.Name) attrs[a.Name] = a.Value ?? '';
        const u = this.addUser(username, attrs);
        return { User: this.toUserType(u) };
      }
      case 'AdminGetUserCommand': {
        const u = this.find(input.Username);
        return { Username: u.username, Enabled: u.enabled, UserStatus: u.status, UserAttributes: this.toAttrs(u) };
      }
      case 'GetGroupCommand':
        if (!this.groupNames.has(String(input.GroupName))) throw Object.assign(new Error('Group not found.'), { name: 'ResourceNotFoundException' });
        return { Group: { GroupName: input.GroupName } };
      case 'CreateGroupCommand':
        this.groupNames.add(String(input.GroupName));
        return { Group: { GroupName: input.GroupName } };
      case 'AdminAddUserToGroupCommand':
        this.find(input.Username).groups.add(String(input.GroupName));
        return {};
      case 'AdminRemoveUserFromGroupCommand':
        this.find(input.Username).groups.delete(String(input.GroupName));
        return {};
      case 'AdminListGroupsForUserCommand':
        return { Groups: [...this.find(input.Username).groups].map((GroupName) => ({ GroupName })) };
      case 'ListUsersInGroupCommand':
        return { Users: [...this.users.values()].filter((u) => u.groups.has(String(input.GroupName))).map((u) => this.toUserType(u)) };
      case 'AdminUpdateUserAttributesCommand': {
        const u = this.find(input.Username);
        for (const a of (input.UserAttributes as Attr[]) ?? []) if (a.Name) u.attributes[a.Name] = a.Value ?? '';
        return {};
      }
      case 'AdminDisableUserCommand':
        this.find(input.Username).enabled = false;
        return {};
      case 'AdminEnableUserCommand':
        this.find(input.Username).enabled = true;
        return {};
      case 'AdminUserGlobalSignOutCommand':
        this.find(input.Username).globalSignOuts++;
        return {};
      case 'AdminDeleteUserCommand':
        this.find(input.Username);
        this.users.delete(String(input.Username));
        return {};
      default:
        throw new Error(`FakeCognito: ${name} is not implemented — add it to test/integration/core/fake-cognito.ts`);
    }
  }
}
