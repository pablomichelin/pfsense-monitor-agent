import { Injectable } from '@nestjs/common';
import { connect, isIP, Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import {
  NotificationMessage,
  NotificationProvider,
  NotificationSendResult,
} from './notification-provider.interface';

type SmtpSecurity = 'auto' | 'starttls' | 'tls' | 'none';

@Injectable()
export class EmailNotificationProvider implements NotificationProvider {
  async send(
    publicConfig: Record<string, unknown>,
    secrets: Record<string, unknown>,
    message: NotificationMessage,
  ): Promise<NotificationSendResult> {
    const host = String(publicConfig.smtp_host ?? '').trim();
    const port = Number(publicConfig.smtp_port ?? 587);
    const from = String(publicConfig.from ?? '').trim();
    const to = String(publicConfig.to ?? '').trim();
    const security = String(publicConfig.smtp_security ?? 'auto');

    if (!host || !from || !to) {
      return { ok: false, error: 'smtp_host, from and to are required' };
    }
    if (!['auto', 'starttls', 'tls', 'none'].includes(security)) {
      return { ok: false, error: 'invalid smtp_security (auto, starttls, tls or none)' };
    }

    const payload = [
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${message.subject}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      message.body.replace(/\r\n|\r|\n/g, '\r\n').replace(/(^|\r\n)\./g, '$1..'),
      '',
    ].join('\r\n');

    const user = String(secrets.smtp_user ?? '').trim();
    const password = String(secrets.smtp_password ?? '');

    try {
      await this.sendSmtp({
        host,
        port,
        from,
        to,
        payload,
        security: security as SmtpSecurity,
        user: user || undefined,
        password: password || undefined,
      });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : 'smtp send failed',
      };
    }
  }

  private sendSmtp(input: {
    host: string;
    port: number;
    from: string;
    to: string;
    payload: string;
    security: SmtpSecurity;
    user?: string;
    password?: string;
  }): Promise<void> {
    return new Promise((resolve, reject) => {
      let encrypted = input.security === 'tls' || (input.security === 'auto' && input.port === 465);
      const tlsOptions = {
        host: input.host,
        servername: isIP(input.host) ? undefined : input.host,
      };
      let socket: Socket = encrypted
        ? connectTls({ ...tlsOptions, port: input.port })
        : connect({ host: input.host, port: input.port });
      const commands: Array<{
        line: string; replies: number[]; acceptsMessage?: boolean; ehlo?: boolean; startTls?: boolean;
      }> = [
        { line: 'EHLO monitor-pfsense', replies: [250], ehlo: true },
      ];

      if (input.user && input.password) {
        commands.push(
          { line: 'AUTH LOGIN', replies: [334] },
          { line: Buffer.from(input.user).toString('base64'), replies: [334] },
          { line: Buffer.from(input.password).toString('base64'), replies: [235] },
        );
      }

      commands.push(
        { line: `MAIL FROM:<${input.from}>`, replies: [250] },
        { line: `RCPT TO:<${input.to}>`, replies: [250, 251] },
        { line: 'DATA', replies: [354] },
        { line: `${input.payload}\r\n.`, replies: [250], acceptsMessage: true },
        { line: 'QUIT', replies: [221] },
      );

      let index = 0;
      let response = '';
      let expectedReplies = [220];
      let messageAccepted = false;
      let replyLines: string[] = [];
      let settled = false;

      const handleConnectionFailure = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        socket.destroy();
        if (messageAccepted) {
          resolve();
        } else {
          reject(error);
        }
      };

      const sendNext = () => {
        if (settled) return;
        const command = commands[index];
        if (!command) {
          settled = true;
          clearTimeout(deadline);
          socket.end();
          resolve();
          return;
        }

        index += 1;
        expectedReplies = command.replies;
        replyLines = [];
        socket.write(`${command.line}\r\n`);
      };

      const handleData = (chunk: string) => {
        if (settled) return;
        response += chunk;
        let endOfLine = response.indexOf('\n');
        while (endOfLine !== -1) {
          const line = response.slice(0, endOfLine).replace(/\r$/, '');
          response = response.slice(endOfLine + 1);
          endOfLine = response.indexOf('\n');
          const reply = /^(\d{3})([- ]|$)/.exec(line);
          if (!reply || !expectedReplies.includes(Number(reply[1]))) {
            handleConnectionFailure(new Error(`smtp error: ${line}`));
            return;
          }
          replyLines.push(line);
          if (reply[2] !== '-') {
            const command = commands[index - 1];
            if (command?.ehlo && !encrypted && input.security !== 'none') {
              if (replyLines.some((entry) => /^250[ -]STARTTLS(?:\s|$)/i.test(entry))) {
                commands.splice(index, 0, { line: 'STARTTLS', replies: [220], startTls: true });
              } else if (input.security === 'starttls') {
                handleConnectionFailure(new Error('SMTP server does not advertise STARTTLS'));
                return;
              }
            }
            if (command?.startTls) {
              // Stop reading plaintext before TLS, then repeat EHLO after the handshake.
              socket.removeListener('data', handleData);
              socket.removeListener('error', handleConnectionFailure);
              socket.removeListener('close', handleClose);
              socket.removeListener('timeout', handleTimeout);
              socket.setTimeout(0);
              response = '';
              const secureSocket = connectTls({ ...tlsOptions, socket });
              socket = secureSocket;
              attachSocket();
              secureSocket.once('secureConnect', () => {
                encrypted = true;
                commands.splice(index, 0, { line: 'EHLO monitor-pfsense', replies: [250], ehlo: true });
                sendNext();
              });
              return;
            }
            if (command?.acceptsMessage) {
              // DATA has succeeded. A later QUIT failure must not resend the message.
              messageAccepted = true;
            }
            sendNext();
          }
        }
      };

      const handleTimeout = () => {
        handleConnectionFailure(new Error('smtp timeout'));
      };
      const deadline = setTimeout(handleTimeout, 30_000);
      const handleClose = () => {
        handleConnectionFailure(new Error('smtp connection closed before completion'));
      };
      const attachSocket = () => {
        socket.setEncoding('utf8');
        socket.on('data', handleData);
        socket.setTimeout(10_000, handleTimeout);
        socket.on('error', handleConnectionFailure);
        socket.once('close', handleClose);
      };
      attachSocket();
    });
  }
}
