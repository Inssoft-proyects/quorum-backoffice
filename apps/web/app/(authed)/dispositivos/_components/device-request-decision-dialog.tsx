'use client';
import { useState, type FormEvent } from 'react';
import type { DeviceRequestAdminItem } from '@quorum-backoffice/shared';
import {
  DEVICE_REQUEST_REJECT_COMMENT_MAX,
  DeviceRequestRejectReason,
  REJECT_REASON_TEXT,
} from '@quorum-backoffice/shared';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Label } from '@/components/ui/label';
import { Alert } from '@/components/ui/alert';
import { Select } from '@/components/ui/select';
import { OtpInput } from '@/components/ui/otp-input';
import { ApiError, approveDeviceRequest, rejectDeviceRequest } from '@/lib/api-client';

interface Props {
  decision: { item: DeviceRequestAdminItem; kind: 'approve' | 'reject' } | null;
  onClose: () => void;
  onSuccess: () => void;
}
const reasons = DeviceRequestRejectReason.options.map((value) => ({
  value,
  label: REJECT_REASON_TEXT[value],
}));
export function DeviceRequestDecisionDialog({ decision, onClose, onSuccess }: Props) {
  const [comment, setComment] = useState('');
  const [reason, setReason] = useState<DeviceRequestRejectReason>('otro');
  const [otp, setOtp] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  function reset() {
    setComment('');
    setReason('otro');
    setOtp('');
    setError(null);
    setLoading(false);
  }
  function close() {
    reset();
    onClose();
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!decision) return;
    if (otp.length !== 6) {
      setError('Ingresa el código OTP de 6 caracteres.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      if (decision.kind === 'approve')
        await approveDeviceRequest(
          decision.item.request_id,
          { ...(comment ? { comment } : {}) },
          otp,
        );
      else
        await rejectDeviceRequest(
          decision.item.request_id,
          { reject_reason: reason, ...(comment ? { reject_comment: comment } : {}) },
          otp,
        );
      reset();
      onSuccess();
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.code === 'otp_invalid'
            ? 'Código OTP inválido o expirado.'
            : err.code === 'otp_required'
              ? 'Código OTP requerido.'
              : err.code === 'deny.request_already_decided'
                ? `La solicitud ya no está pendiente. Estado actual: ${(err.details as { status?: string } | undefined)?.status ?? 'no disponible'}.`
                : err.code === 'deny.request_unknown'
                  ? 'Solicitud no encontrada.'
                  : err.code === 'forbidden'
                    ? 'No tienes permiso para decidir esta solicitud.'
                    : err.message
          : 'Error de red. Intenta de nuevo.';
      setError(msg);
    } finally {
      setLoading(false);
    }
  }
  const title = decision?.kind === 'approve' ? 'Aprobar solicitud' : 'Rechazar solicitud';
  return (
    <Dialog
      open={decision !== null}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent data-testid="device-request-decision-dialog">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            Solicitud de {decision?.item.student?.name ?? 'alumno'} ·{' '}
            {decision?.item.device.serial_number}. Ingresa el código OTP para confirmar.
          </DialogDescription>
        </DialogHeader>
        <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
          {error ? (
            <Alert variant="destructive" role="alert">
              {error}
            </Alert>
          ) : null}
          {decision?.kind === 'reject' ? (
            <div className="flex flex-col gap-2">
              <Label htmlFor="request-reason">Motivo del rechazo</Label>
              <Select
                id="request-reason"
                options={reasons}
                value={reason}
                onChange={(e) => setReason(e.target.value as DeviceRequestRejectReason)}
              />
            </div>
          ) : null}
          <Field
            id="request-comment"
            type="text"
            maxLength={DEVICE_REQUEST_REJECT_COMMENT_MAX}
            label="Comentario (opcional)"
            placeholder="Comentario"
            value={comment}
            onChange={setComment}
            disabled={loading}
          />
          <div className="flex flex-col gap-1.5">
            <Label>Código OTP</Label>
            <OtpInput
              mode="alphanumeric"
              value={otp}
              onChange={setOtp}
              disabled={loading}
              aria-label="Código OTP"
            />
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close} disabled={loading}>
              Cancelar
            </Button>
            <Button
              type="submit"
              variant={decision?.kind === 'reject' ? 'destructive' : 'default'}
              disabled={
                otp.length !== 6 || comment.length > DEVICE_REQUEST_REJECT_COMMENT_MAX || loading
              }
            >
              {loading ? 'Procesando…' : decision?.kind === 'approve' ? 'Aprobar' : 'Rechazar'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
