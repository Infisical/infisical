import { DevicePostureProviderList } from "@app/pages/pam/components/policyEditors/DevicePosturePolicyEditor";

import { TDraftCondition } from "./autoApprovalDraft";

type Props = {
  condition: TDraftCondition;
  isError: boolean;
  onChange: (condition: TDraftCondition) => void;
};

export const AutoApprovalDevicePostureCondition = ({ condition, isError, onChange }: Props) => (
  <div className="flex flex-col gap-2 pt-1 pb-1">
    <DevicePostureProviderList
      providers={condition.devicePosture?.providers ?? []}
      isCompact
      isError={isError}
      onChange={(next) => onChange({ ...condition, devicePosture: { providers: next } })}
    />
    <p className="px-1.5 text-xs text-muted">
      Sessions can only start from the device that was checked.
    </p>
  </div>
);
