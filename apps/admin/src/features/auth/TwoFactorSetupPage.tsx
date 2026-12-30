import {
  Button,
  Card,
  CardContent,
  Container,
  ErrorText,
  H2,
  Input,
  InputGroup,
  SuccessText,
  Typography,
} from '@pairflix/components';
import { useQueryClient } from '@tanstack/react-query';
import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { twoFactor } from '../../services/api';
import type { AdminUser } from '../../services/api/auth';
import * as styles from './TwoFactorSetupPage.css';

// requireAdmin (services/api/src/middleware/auth.ts) 403s every /api/admin/* route until
// the caller has TOTP enrolled -- AdminRoute (routes/AppRoutes.tsx) sends an admin here instead
// of the dashboard until they complete this once.
const TwoFactorSetupPage: React.FC = () => {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [currentPassword, setCurrentPassword] = useState('');
  const [isStarting, setIsStarting] = useState(false);
  const [secret, setSecret] = useState('');
  const [otpauthUrl, setOtpauthUrl] = useState('');
  const [code, setCode] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [error, setError] = useState('');
  const [isVerifying, setIsVerifying] = useState(false);

  const handleEnroll = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setIsStarting(true);

    try {
      const result = await twoFactor.enroll(currentPassword);
      setSecret(result.secret);
      setOtpauthUrl(result.otpauthUrl);
      setCurrentPassword('');
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Failed to start 2FA setup'
      );
    } finally {
      setIsStarting(false);
    }
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setIsVerifying(true);

    try {
      const result = await twoFactor.verify(code);
      setBackupCodes(result.backupCodes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invalid or expired code');
    } finally {
      setIsVerifying(false);
    }
  };

  if (backupCodes) {
    return (
      <Container className={styles.setupContainer} maxWidth="sm">
        <Card className={styles.setupCard}>
          <CardContent>
            <H2 gutterBottom>2FA enabled</H2>
            <SuccessText gutterBottom>
              Two-factor authentication is now active on your account.
            </SuccessText>
            <Typography variant="body2" gutterBottom>
              Save these backup codes somewhere safe -- each works once if you
              lose access to your authenticator app, and they won&apos;t be
              shown again.
            </Typography>
            <div className={styles.backupCodeList}>
              {backupCodes.map(backupCode => (
                <span key={backupCode}>{backupCode}</span>
              ))}
            </div>
            <Button
              variant="primary"
              isFullWidth
              onClick={() => {
                // Patch the cached user directly instead of refetching -- a successful verify()
                // call already tells us totpEnabled is now true, and AdminRoute reads this
                // synchronously on the very next render (see the race this avoids in TwoFactorSetupRoute:
                // an earlier version refreshed on verify, which yanked this screen away before
                // the admin could read their backup codes).
                queryClient.setQueryData<AdminUser | null>(['auth'], old =>
                  old ? { ...old, totpEnabled: true } : old
                );
                navigate('/', { replace: true });
              }}
            >
              Continue to dashboard
            </Button>
          </CardContent>
        </Card>
      </Container>
    );
  }

  if (!otpauthUrl) {
    return (
      <Container className={styles.setupContainer} maxWidth="sm">
        <Card className={styles.setupCard}>
          <CardContent>
            <form className={styles.setupForm} onSubmit={handleEnroll}>
              <H2 gutterBottom>Set up two-factor authentication</H2>
              <Typography variant="body2" gutterBottom>
                Admin accounts require 2FA. Enter your current password to
                start.
              </Typography>

              {error && (
                <ErrorText role="alert" gutterBottom>
                  {error}
                </ErrorText>
              )}

              <InputGroup isFullWidth>
                <Input
                  type="password"
                  aria-label="Current password"
                  placeholder="Current password"
                  value={currentPassword}
                  onChange={e => setCurrentPassword(e.target.value)}
                  required
                  isFullWidth
                  disabled={isStarting}
                  autoComplete="current-password"
                />
              </InputGroup>

              <Button
                type="submit"
                variant="primary"
                isFullWidth
                disabled={isStarting || !currentPassword}
              >
                {isStarting ? 'Checking...' : 'Continue'}
              </Button>
            </form>
          </CardContent>
        </Card>
      </Container>
    );
  }

  return (
    <Container className={styles.setupContainer} maxWidth="sm">
      <Card className={styles.setupCard}>
        <CardContent>
          <form className={styles.setupForm} onSubmit={handleVerify}>
            <H2 gutterBottom>Set up two-factor authentication</H2>
            <Typography variant="body2" gutterBottom>
              Scan the link below in an authenticator app (or enter the secret
              manually), then confirm with a code.
            </Typography>

            {error && <ErrorText gutterBottom>{error}</ErrorText>}

            <Typography variant="caption">Setup link</Typography>
            <div className={styles.secretBlock}>{otpauthUrl}</div>
            <Typography variant="caption">Manual entry secret</Typography>
            <div className={styles.secretBlock}>{secret}</div>

            <InputGroup isFullWidth>
              <Input
                type="text"
                placeholder="6-digit code"
                value={code}
                onChange={e => setCode(e.target.value)}
                required
                isFullWidth
                disabled={isVerifying}
                autoComplete="one-time-code"
              />
            </InputGroup>

            <Button
              type="submit"
              variant="primary"
              isFullWidth
              disabled={isVerifying || !code.trim()}
            >
              {isVerifying ? 'Verifying...' : 'Verify and enable 2FA'}
            </Button>
          </form>
        </CardContent>
      </Card>
    </Container>
  );
};

export default TwoFactorSetupPage;
