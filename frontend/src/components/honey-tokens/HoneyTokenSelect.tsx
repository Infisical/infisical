import { ProviderIcon } from "@app/components/v3/platform/ProviderIcon";
import { HONEY_TOKEN_MAP } from "@app/helpers/honeyTokens";
import { HoneyTokenType } from "@app/hooks/api/honeyTokens/enums";

type Props = {
  onSelect: (type: HoneyTokenType) => void;
};

const HONEY_TOKEN_OPTIONS = Object.values(HoneyTokenType);

const ProviderCard = ({ type, onClick }: { type: HoneyTokenType; onClick: () => void }) => {
  const { name, image, description } = HONEY_TOKEN_MAP[type];

  return (
    <button
      type="button"
      onClick={onClick}
      className="group flex cursor-pointer flex-col gap-3 rounded-md border border-border bg-card p-4 text-left transition-colors hover:border-border-strong hover:bg-surface-hover/50"
    >
      <div className="flex h-9 w-9 items-center justify-center rounded-md bg-surface-hover">
        <ProviderIcon icon={image} alt={`${name} logo`} className="h-6 w-6 object-contain" />
      </div>
      <div className="flex flex-col gap-1">
        <p className="text-sm font-semibold text-foreground">{name}</p>
        <p className="text-xs leading-relaxed text-muted">{description}</p>
      </div>
    </button>
  );
};

export const HoneyTokenSelect = ({ onSelect }: Props) => {
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
      {HONEY_TOKEN_OPTIONS.map((type) => (
        <ProviderCard key={type} type={type} onClick={() => onSelect(type)} />
      ))}
    </div>
  );
};
