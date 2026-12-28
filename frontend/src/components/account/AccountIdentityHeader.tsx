import { useEffect, useState } from "react";
import { Mail, Phone, Calendar, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatAccountDate, getDisplayName, getInitials, type ProfileData } from "./types";

interface AccountIdentityHeaderProps {
  profile: ProfileData;
  email?: string | null;
  memberSince?: string | null;
  onEditProfile: () => void;
}

const AccountIdentityHeader = ({
  profile,
  email,
  memberSince,
  onEditProfile,
}: AccountIdentityHeaderProps) => {
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
  }, [profile.avatar_url]);

  const displayName = getDisplayName(profile.full_name, email);
  const initials = getInitials(profile.full_name, email);
  const formattedMemberSince = formatAccountDate(memberSince);
  const showAvatarImage = Boolean(profile.avatar_url) && !imageFailed;

  return (
    <section
      aria-label="Account identity"
      className="relative overflow-hidden rounded-2xl border border-border/90 bg-card shadow-sm"
    >
      <div aria-hidden="true" className="h-1 w-full bg-primary" />
      <div className="flex flex-col gap-4 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div className="flex min-w-0 items-start gap-3.5 sm:items-center sm:gap-4">
          {showAvatarImage ? (
            <img
              src={profile.avatar_url ?? undefined}
              alt={`${displayName} profile photo`}
              onError={() => setImageFailed(true)}
              className="h-14 w-14 shrink-0 rounded-full border border-border object-cover sm:h-16 sm:w-16"
            />
          ) : (
            <div
              aria-hidden="true"
              className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-primary font-heading text-lg font-bold tracking-tight text-primary-foreground shadow-sm sm:h-16 sm:w-16 sm:text-xl"
            >
              {initials}
            </div>
          )}

          <div className="min-w-0 flex-1 space-y-1">
            <h1 className="font-heading text-xl font-semibold tracking-[-0.01em] text-foreground break-words sm:text-2xl">
              {displayName}
            </h1>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground sm:text-sm">
              {email && (
                <span className="inline-flex min-w-0 items-center gap-1.5 break-all">
                  <Mail className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                  <span>{email}</span>
                </span>
              )}
              {profile.phone.trim() && (
                <span className="inline-flex items-center gap-1.5 tabular-nums">
                  <Phone className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                  <span>{profile.phone.trim()}</span>
                </span>
              )}
              {formattedMemberSince && (
                <span className="inline-flex items-center gap-1.5 tabular-nums">
                  <Calendar className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
                  <span>Member since {formattedMemberSince}</span>
                </span>
              )}
            </div>
          </div>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onEditProfile}
          className="h-10 w-full shrink-0 gap-2 font-medium sm:w-auto"
        >
          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Edit Profile</span>
        </Button>
      </div>
    </section>
  );
};

export default AccountIdentityHeader;
