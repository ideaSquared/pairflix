import userEvent from '@testing-library/user-event';
import type { Mock } from 'vitest';
import { twoFactor } from '../../../services/api';
import { render, screen } from '../../../tests/setup';
import TwoFactorSetupPage from '../TwoFactorSetupPage';

vi.mock('../../../services/api', async () => ({
  ...(await vi.importActual('../../../services/api')),
  twoFactor: { enroll: vi.fn(), verify: vi.fn() },
}));

const OTPAUTH_URL = 'otpauth://totp/Pairflix:admin@example.com?secret=KEY123';

const submitPassword = async (password: string) => {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText('Current password'), password);
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  return user;
};

describe('TwoFactorSetupPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (twoFactor.enroll as Mock).mockResolvedValue({
      secret: 'KEY123',
      otpauthUrl: OTPAUTH_URL,
    });
    (twoFactor.verify as Mock).mockResolvedValue({
      backupCodes: ['code-1', 'code-2'],
    });
  });

  it('starts set-up only once the current password is given', async () => {
    render(<TwoFactorSetupPage />);

    expect(twoFactor.enroll).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();

    await submitPassword('old-secret');

    expect(twoFactor.enroll).toHaveBeenCalledTimes(1);
    expect(twoFactor.enroll).toHaveBeenCalledWith('old-secret');
    expect(await screen.findByText('KEY123')).toBeInTheDocument();
    expect(screen.getByText(OTPAUTH_URL)).toBeInTheDocument();
    expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument();
  });

  it('shows a refused password as an alert and lets the admin try again', async () => {
    (twoFactor.enroll as Mock).mockRejectedValueOnce(
      new Error('Current password is incorrect')
    );
    render(<TwoFactorSetupPage />);

    await submitPassword('wrong');

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Current password is incorrect'
    );
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();
  });

  it('shows the backup codes after a correct code', async () => {
    render(<TwoFactorSetupPage />);

    const user = await submitPassword('old-secret');
    await user.type(
      await screen.findByPlaceholderText('6-digit code'),
      '123456'
    );
    await user.click(
      screen.getByRole('button', { name: 'Verify and enable 2FA' })
    );

    expect(twoFactor.verify).toHaveBeenCalledWith('123456');
    expect(await screen.findByText('code-1')).toBeInTheDocument();
    expect(screen.getByText('code-2')).toBeInTheDocument();
  });
});
