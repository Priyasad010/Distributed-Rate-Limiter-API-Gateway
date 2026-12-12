import { ArgumentsHost, BadRequestException, HttpException } from '@nestjs/common';
import { AllExceptionsFilter } from './all-exceptions.filter';

function run(exception: unknown, headersSent = false) {
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  const host = { switchToHttp: () => ({ getResponse: () => ({ status, json, headersSent }) }) } as unknown as ArgumentsHost;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  new AllExceptionsFilter().catch(exception, host);
  return { status, json };
}

describe('AllExceptionsFilter', () => {
  afterEach(() => jest.restoreAllMocks());

  it('preserves HttpException status and body (e.g. 429 payloads, validation errors)', () => {
    const { status, json } = run(new HttpException({ statusCode: 429, message: 'Rate limit exceeded' }, 429));
    expect(status).toHaveBeenCalledWith(429);
    expect(json).toHaveBeenCalledWith({ statusCode: 429, message: 'Rate limit exceeded' });
    expect(run(new BadRequestException('bad')).status).toHaveBeenCalledWith(400);
  });

  it('hides internals of unexpected errors behind a generic 500', () => {
    const { status, json } = run(new Error('password=hunter2 leaked'));
    expect(status).toHaveBeenCalledWith(500);
    expect(json).toHaveBeenCalledWith({ statusCode: 500, message: 'Internal server error' });
  });

  it('does nothing once headers are already sent', () => {
    const { status } = run(new Error('x'), true);
    expect(status).not.toHaveBeenCalled();
  });
});
