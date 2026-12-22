import { Test, TestingModule } from '@nestjs/testing';
import { CookieService, TOKEN_KEY } from './cookie.service';
import { JwtService } from '@nestjs/jwt';
import { UserInfo } from '../../restricted-endpoints/session/user-auth.dto';
import { ExecutionContext } from '@nestjs/common';

function createContext() {
  const user = new UserInfo('user-id', 'Username', ['user_app']);
  const request = { user: user };
  const cookies: Record<string, string> = {};
  const setCookieMock = jest.fn(
    (key: string, value: string, _options: { expires: Date }) =>
      (cookies[key] = value),
  );
  const response = {
    cookies: cookies,
    cookie: setCookieMock,
  };
  const context: ExecutionContext = {
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as any;
  return { context, response, setCookieMock };
}

describe('CookieService', () => {
  let service: CookieService;
  let mockJwtService: JwtService;
  const jwtToken = 'JWT_TOKEN';

  beforeEach(async () => {
    mockJwtService = { sign: () => jwtToken } as any;
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CookieService,
        { provide: JwtService, useValue: mockJwtService },
      ],
    }).compile();

    service = module.get<CookieService>(CookieService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should set a cookie containing the user info on the response', () => {
    const { context, response, setCookieMock } = createContext();
    jest.spyOn(mockJwtService, 'sign');

    service.addResponseCookie(context);

    expect(setCookieMock).toHaveBeenCalledWith(
      TOKEN_KEY,
      jwtToken,
      expect.anything(),
    );
    expect(mockJwtService.sign).toHaveBeenCalledWith(
      {
        sub: 'user-id',
        name: 'Username',
        roles: ['user_app'],
      },
      expect.anything(),
    );
    expect(response['cookies'][TOKEN_KEY]).toBe(jwtToken);
  });

  it('should sign a JWT that expires together with the cookie (2h)', () => {
    const jwtService = new JwtService({ secret: 'test-secret' });
    const { context, setCookieMock } = createContext();

    new CookieService(jwtService).addResponseCookie(context);

    const [, token, options] = setCookieMock.mock.calls[0];
    const { iat, exp } = jwtService.verify(token);
    expect(exp - iat).toBe(2 * 60 * 60);
    expect(options.expires.getTime()).toBeCloseTo(exp * 1000, -4);
  });
});
