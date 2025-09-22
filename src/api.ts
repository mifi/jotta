import ky, { HTTPError, KyRequest, KyResponse, NormalizedOptions } from 'ky';
import { XMLParser } from 'fast-xml-parser';
import { z } from 'zod';
import invariant from 'tiny-invariant';


export type AuthToken = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
} & Record<string, unknown>;

export interface State {
  token?: AuthToken;
  username?: string;
}

export type GetFileParams = { mode: 'bin' } | { mode: 'thumb', ts: 'WS' | 'WM' | 'WL' | 'WXL' } | { mode: 'enableShare' } | { mode: 'disableShare' };

const parseJottaDate = (str: string) => new Date(Date.parse(str.replace(/^(\d{4}-\d{2}-\d{2})-?/, '$1')));

const fileFolderBaseSchema = z.object({
  name: z.string(),
});

const fileSchema = fileFolderBaseSchema.extend({
  created: z.string().transform((str) => parseJottaDate(str)),
  modified: z.string().transform((str) => parseJottaDate(str)),
  updated: z.string().transform((str) => parseJottaDate(str)),
  uuid: z.uuid(),
  number: z.number(),
  state: z.string(), // probably "COMPLETED"
  mime: z.string(),
  size: z.number(),
  md5: z.string().length(32), // MD5 hashes are 32 hex chars
  path: z.string(),

  // only present if the file has been publicly shared
  publicSecret: z.string().optional(),
  publicDownloadUrl: z.string().optional(),
  publicShareUrl: z.string().optional(),
});

export type File = z.infer<typeof fileSchema>;

const folderSchema = fileFolderBaseSchema.extend({
  deleted: z.boolean().optional(),
  path: z.string().optional(),
  files: fileSchema.array().optional(),
});

export type Folder = z.infer<typeof folderSchema>;

const rootPath = '';

export default function makeApi({
  clientId = 'jottacli',
  tokenEndpoint = 'https://id.jottacloud.com/auth/realms/jottacloud/protocol/openid-connect/token',
  wwwUrl = 'https://www.jottacloud.com/',
  apiBaseUrl = 'https://api.jottacloud.com/',
  jfsBaseUrl = 'https://jfs.jottacloud.com/jfs/',
  defaultDevice = 'Jotta',
  defaultMountpoint = 'Archive',
  initialState,
  onStateUpdated,
  onAuthFailed,
}: {
  clientId?: string;
  tokenEndpoint?: string;
  wwwUrl?: string;
  apiBaseUrl?: string;
  jfsBaseUrl?: string;
  defaultDevice?: string;
  defaultMountpoint?: string;
  initialState: State,
  onStateUpdated: (state: State) => Promise<void> | void;
  onAuthFailed: () => void;
}) {
  let refreshingTokenPromise: Promise<AuthToken> | undefined;
  // const wellKnownUrl = 'https://id.jottacloud.com/auth/realms/jottacloud/.well-known/openid-configuration';

  let state: State = initialState;

  function getUsername() {
    invariant(state.username != null, 'Please login first');
    return state.username;
  }

  async function setState(newState?: Partial<State> | undefined) {
    state = newState == null ? {} : { ...state, ...newState };
    await onStateUpdated(state);
  }

  async function authenticate(personalLoginTokenBase64: string) {
    // Note: the personal login token expires after it has been used here

    const loginTokenJson = atob(personalLoginTokenBase64);
    const loginToken = JSON.parse(loginTokenJson);

    // console.log('Parsed login token:', loginToken);

    // Fetch well-known endpoint
    // const wellKnown = await ky.get(loginToken.well_known_link).json<{ token_endpoint: string }>();
    // const tokenEndpoint = wellKnown.token_endpoint;
    // console.log('Token endpoint:', tokenEndpoint);

    // Request OAuth2 token
    const params = new URLSearchParams({
      client_id: clientId,
      grant_type: 'password',
      username: loginToken.username,
      password: loginToken.auth_token,
      scope: 'openid offline_access',
    });

    const response = await ky.post(tokenEndpoint, { body: params }).json<AuthToken>();
    await setState({ token: response, username: loginToken.username });
    return response;
  }

  async function doRefreshToken(token: AuthToken) {
    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: token.refresh_token,
    });

    return ky.post(tokenEndpoint, { body: params }).json<AuthToken>();
  }

  async function refreshToken(token: AuthToken) {
    // make sure only one refreshToken request is active at a time, and have other requests wait for it
    if (refreshingTokenPromise == null) {
      refreshingTokenPromise = (async () => {
        try {
          const newToken = await doRefreshToken(token);
          await setState({ ...state, token: newToken });
          return newToken;
        } catch (err) {
          if (err instanceof HTTPError && err.response.status >= 400 && err.response.status < 500) {
            // probably the refresh token is invalid/expired
            await setState();
            onAuthFailed();
          }
          throw err;
        } finally {
          refreshingTokenPromise = undefined;
        }
      })();
    }

    return refreshingTokenPromise;
  }

  const getAuthHeader = (accessToken: string) => ({ authorization: `Bearer ${accessToken}` });

  async function refreshTokenHook(request: KyRequest, _options: NormalizedOptions, response: KyResponse) {
    const { token } = state;
    if (response.status === 401 && token != null) {
      const newToken = await refreshToken(token);

      // Retry the original request with updated token
      request.headers.set('Authorization', getAuthHeader(newToken.access_token).authorization);
      return ky(request);
    }

    return response;
  }

  function getApiClient() {
    return ky.extend({
      prefixUrl: apiBaseUrl,
    }).extend({
      headers: {
        ...(state.token && getAuthHeader(state.token.access_token)),
      },
      hooks: {
        afterResponse: [refreshTokenHook],
      },
    });
  }

  function getJfsClient() {
    return ky.extend({
      prefixUrl: jfsBaseUrl,
      headers: {
        ...(state.token && getAuthHeader(state.token.access_token)),
        Accept: 'application/xml',
      },
      hooks: {
        afterResponse: [refreshTokenHook],
      },
    });
  }

  function getJottaRoot(mountpoint?: true, device?: true, username?: true) {
    const segs: string[] = [];
    if (username) segs.push(encodeURIComponent(getUsername()));
    if (device) segs.push(encodeURIComponent(defaultDevice));
    if (mountpoint) segs.push(encodeURIComponent(defaultMountpoint));
    return segs.join('/');
  }

  function getFilePath(path = rootPath) {
    invariant(!path.startsWith('/'), 'Path must not start with /');
    return `${getJottaRoot(true, true, true)}/${encodeURIComponent(path)}`;
  }

  async function getCustomerInfo() {
    return getApiClient()('account/v1/customer').json();
  }

  function parseFileResponse(xmlText: string) {
    // console.log(xmlText)

    // Parse XML with fast-xml-parser
    const parser = new XMLParser({ ignoreAttributes: false });
    const data = parser.parse(xmlText);

    // console.dir(data, { depth: null })

    const folderRoot = data.mountPoint ?? data.folder;

    const mapFile = (f: { currentRevision?: object, publicURI?: string, publicSharePath?: string } & Record<string, unknown>, folder: { '@_name': string, path: { '#text': string }, abspath: { '#text': string } }, includeLastSeg: boolean) => {
      invariant(folder['@_name'] != null);
      invariant(folder.path['#text'] != null);
      const absPath = includeLastSeg ? `${folder.path['#text']}/${folder['@_name']}` : folder.path['#text'];
      const path = absPath.replace(/^(?:\/[^/]+){3}\//, ''); // remove /username/device/mountpoint/
      return {
        uuid: f['@_uuid'],
        name: f['@_name'],
        path,
        ...f.currentRevision,
        ...('publicURI' in f && {
          publicSecret: f.publicURI,
          publicDownloadUrl: `${wwwUrl}opin/io/downloadPublic/${getUsername()}/${f.publicURI}`,
        }),
        ...('publicSharePath' in f && { publicShareUrl: `${wwwUrl}${f.publicSharePath}` }),
      };
    };

    if (folderRoot == null) {
      // assume it's a file:
      const fileRoot = data.file;
      invariant(fileRoot != null, 'Expected data.file to be present');
      return fileSchema.parse(mapFile(data.file, fileRoot, false));
    }

    // it's a folder:

    const foldersRaw = folderRoot.folders?.folder ? (Array.isArray(folderRoot.folders.folder) ? folderRoot.folders.folder : [folderRoot.folders.folder]) : [];
    const filesRaw = folderRoot.files?.file ? (Array.isArray(folderRoot.files.file) ? folderRoot.files.file : [folderRoot.files.file]) : [];

    const folders = folderSchema.array().parse(foldersRaw.map((f: Record<string, unknown>) => ({
      name: f['@_name'],
    })));

    const files = fileSchema.array().parse(filesRaw.map((f: Record<string, unknown>) => mapFile(f, folderRoot, true)));

    return { folders, files };
  }

  async function listFiles(path?: string) {
    const xmlText = await getJfsClient()(getFilePath(path)).text();

    return parseFileResponse(xmlText);
  }

  async function listFilesRecursive(path: string, onFiles: (a: { path: string, files: File[] }) => Promise<void> | void) {
    const root = await listFiles(path);

    if ('files' in root && root.files) {
      await onFiles({ files: root.files, path: path ?? rootPath });
    }
    if ('folders' in root && root.folders) {
      // Recursively list subfolders
      for (const folder of root.folders) {
        const subfolderPath = path ? `${path}/${folder.name}` : folder.name;
        await listFilesRecursive(subfolderPath, onFiles);
      }
    }
  }

  const getFilePathWithParams = (path: string, params: GetFileParams) => (
    `${getFilePath(path)}?${new URLSearchParams(params).toString()}`
  );

  const getFileUrlWithParams = (path: string, params: GetFileParams) => (
    `${jfsBaseUrl}${getFilePathWithParams(path, params)}`
  );

  async function getFile(path: string, { range, ...options }: { range?: { from: number, to: number } } & GetFileParams) {
    const response = await getJfsClient()(
      getFilePathWithParams(path, options),
      {
        headers: {
          ...(range && { Range: `bytes=${range.from}-${range.to}` }),
        },
      },
    );
    invariant(response.body != null, 'Response body is null');
    return response;
  }

  // https://github.com/rclone/rclone/blob/fd1665ae939bf45be102323967c8bcfc60a71635/backend/jottacloud/jottacloud.go#L1613
  async function shareFile(path: string, share: boolean) {
    const response = await getJfsClient()(getFilePathWithParams(path, { mode: share ? 'enableShare' : 'disableShare' })).text();
    const file = parseFileResponse(response);
    invariant('publicDownloadUrl' in file);
    return file;
  }

  return {
    // main API functions
    authenticate,
    refreshToken,
    getCustomerInfo,
    listFiles,
    listFilesRecursive,
    getFile,
    shareFile,
    getJottaRoot,

    // aux functions
    getState: () => state,
    getAuthHeader,
    getDownloadFileUrl: getFileUrlWithParams,
  };
}
