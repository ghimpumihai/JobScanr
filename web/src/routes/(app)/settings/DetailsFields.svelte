<script lang="ts">
  // The Your details fields (#196). The page's {#key section} mounts this afresh each time the section opens, so it
  // starts from the newest saved profile; while mounted, a refreshed `profile` prop never overwrites edits in progress.
  import { DEGREES } from '$lib/eeo';
  import Select from '$lib/components/Select.svelte';
  import type { UserProfile } from '$lib/types';

  let {
    profile: latest,
    gradYear,
    markDirty
  }: { profile: UserProfile | null | undefined; gradYear: { min: number; max: number }; markDirty: () => void } = $props();

  // A copy taken once per mount: neither a new prop nor a change to the passed object reaches the fields.
  // svelte-ignore state_referenced_locally
  const profile = $state.snapshot(latest);
</script>

<div class="block">
  <h3 class="lbl" style="margin: 0">Contact and profile</h3>
  <div class="two">
    <label class="field">First and last name<input class="input" name="fullName" autocomplete="name" value={profile?.full_name ?? ''} /></label>
    <label class="field">Email (from your Google account)<input class="input" value={profile?.email ?? ''} readonly /></label>
    <label class="field">Phone<input class="input" name="phone" type="tel" autocomplete="tel" value={profile?.phone ?? ''} /></label>
    <label class="field">Where you live now<input class="input" name="location" value={profile?.location ?? ''} /></label>
    <label class="field">LinkedIn<input class="input" name="linkedin" type="url" placeholder="https://" value={profile?.linkedin ?? ''} /></label>
    <label class="field">GitHub<input class="input" name="github" type="url" placeholder="https://" value={profile?.github ?? ''} /></label>
    <label class="field">Portfolio<input class="input" name="portfolio" type="url" placeholder="https://" value={profile?.portfolio ?? ''} /></label>
    <label class="field">Years of experience<input class="input" name="yearsExperience" type="number" min="0" max="50" value={profile?.years_experience ?? ''} /></label>
    <label class="field">Notice period (days)<input class="input" name="noticePeriodDays" type="number" min="0" max="365" value={profile?.notice_period_days ?? ''} /></label>
    <label class="field"><span id="lbl-workAuth">Allowed to work in your target countries?</span>
      <Select name="workAuth" labelledby="lbl-workAuth" onvaluechange={markDirty} value={profile?.work_authorization ?? ''} options={[{ value: '', label: 'Not set' }, { value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }]} />
    </label>
    <label class="field"><span id="lbl-requiresSponsorship">Need visa sponsorship, now or later?</span>
      <Select name="requiresSponsorship" labelledby="lbl-requiresSponsorship" onvaluechange={markDirty} value={profile?.requires_sponsorship ?? ''} options={[{ value: '', label: 'Not set' }, { value: 'no', label: 'No' }, { value: 'yes', label: 'Yes' }]} />
    </label>
  </div>
  <p class="help">
    Fill it for me never types these two into a form: the answer depends on the job’s country, so you answer
    each form’s work-permit, visa and salary questions yourself.
  </p>
</div>
<div class="block">
  <h3 class="lbl" style="margin: 0">Education</h3>
  <p class="help">Your highest degree. Fill it for me picks the matching school and degree in the form’s lists.</p>
  <div class="two">
    <label class="field">School or university<input class="input" name="school" maxlength="120" value={profile?.education?.school ?? ''} /></label>
    <label class="field"><span id="lbl-degree">Degree</span>
      <Select name="degree" labelledby="lbl-degree" onvaluechange={markDirty} value={profile?.education?.degree ?? ''} options={[{ value: '', label: 'Not set' }, ...DEGREES]} />
    </label>
    <label class="field">Field of study<input class="input" name="fieldOfStudy" maxlength="120" value={profile?.education?.field_of_study ?? ''} /></label>
    <label class="field">Graduation year<input class="input" name="graduationYear" type="number" min={gradYear.min} max={gradYear.max} value={profile?.education?.graduation_year ?? ''} /></label>
  </div>
</div>
