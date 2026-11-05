import { useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Button, Label } from '@/components/ui';
import { createProjectFromApp, fetchProjectsForMatching } from '@/lib/queries';
import { describeReason, findSimilarProjects } from '@/lib/project-match';
import { isNetworkError } from '@/lib/offline-core';
import type { Project } from '@/lib/types';

const BRONZE = '#1C1A16';
const INK = '#18181B';
const MUTED = '#71717A';
const LINE = '#E4E4E7';
const AMBER_BG = '#FFF7E6';
const AMBER_LINE = '#F2D9A6';
const AMBER_INK = '#8A5A00';

const inputStyle = {
  borderWidth: 1.5,
  borderColor: LINE,
  backgroundColor: '#ffffff',
  borderRadius: 12,
  paddingHorizontal: 16,
  paddingVertical: 12,
  color: INK,
  fontSize: 16,
} as const;

/**
 * "Add a project" (Chanelle, 30 Oct 2026): a worker can add a project that is
 * not in the list yet. While they type, existing projects with a similar name
 * or address are shown so they can pick one instead; adding goes ahead only
 * after they have seen those. The office is notified of every project added
 * this way and can tidy it up on the Projects page.
 */
export default function AddProjectSheet({
  visible,
  onClose,
  businessEntityId,
  businessName,
  projects,
  userId,
  onUseExisting,
  onCreated,
}: {
  visible: boolean;
  onClose: () => void;
  businessEntityId: string;
  businessName?: string | null;
  /** The active projects already on screen (fallback for the duplicate check when offline). */
  projects: Project[];
  userId: string;
  /** The worker chose one of the matches instead of adding a new project. */
  onUseExisting: (project: Project) => void;
  onCreated: (project: Project) => void;
}) {
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [client, setClient] = useState('');
  const [all, setAll] = useState<Project[] | null>(null);
  // The company's full list (archived projects too) is loaded for the check.
  // 'failed' = no answer in time: the list already on this phone is used instead.
  const [poolState, setPoolState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The matches the worker has already looked at (by project id); adding is
  // allowed once every current match has been shown.
  const [seen, setSeen] = useState<string>('');

  useEffect(() => {
    if (!visible) return;
    setName('');
    setAddress('');
    setClient('');
    setError(null);
    setSeen('');
    setAll(null);
    setPoolState('loading');
    let cancelled = false;
    // With no signal this would wait for ever: after 6 seconds carry on with the list already on the phone.
    const giveUp = setTimeout(() => { if (!cancelled) setPoolState((s) => (s === 'loading' ? 'failed' : s)); }, 6000);
    // Archived projects count too: "that job exists, ask the office to restore it".
    fetchProjectsForMatching(businessEntityId)
      .then((p) => { if (!cancelled) { setAll(p); setPoolState('ready'); } })
      .catch(() => { if (!cancelled) setPoolState((s) => (s === 'loading' ? 'failed' : s)); });
    return () => { cancelled = true; clearTimeout(giveUp); };
  }, [visible, businessEntityId]);

  // Adding waits for that check, so similar and archived projects are always shown first.
  const checking = poolState === 'loading';
  const pool = all ?? projects;
  const matches = useMemo(() => findSimilarProjects(pool, name, address), [pool, name, address]);
  const matchKey = matches.map((m) => m.project.id).join(',');
  const reviewed = matches.length === 0 || seen === matchKey;

  const add = async () => {
    if (saving || checking) return;
    const trimmed = name.trim();
    if (trimmed.length < 2) { setError('Enter the project name.'); return; }
    if (!reviewed) { setSeen(matchKey); return; }
    setSaving(true);
    setError(null);
    try {
      const project = await createProjectFromApp({
        userId,
        businessEntityId,
        name: trimmed,
        address: address.trim() || null,
        client: client.trim() || null,
      });
      onCreated(project);
      onClose();
    } catch (e) {
      const message = e instanceof Error ? e.message : '';
      if (/already exists/i.test(message)) {
        // It is there after all: someone added it a moment ago, or an earlier
        // try of ours went through although the answer never reached this
        // phone. Load the list again so it appears below with "Use this".
        setSeen('');
        fetchProjectsForMatching(businessEntityId)
          .then((p) => { setAll(p); setPoolState('ready'); })
          .catch(() => {});
      }
      setError(isNetworkError(e)
        ? 'Adding a project needs a connection. Pick an existing project for now, or try again when you have signal.'
        : message || 'Could not add the project.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <SafeAreaView className="flex-1 bg-paper">
        <View className="flex-row items-center justify-between px-5 pt-4 pb-3 bg-white" style={{ borderBottomWidth: 1, borderBottomColor: LINE }}>
          <View>
            <Text className="text-xl font-bold text-ink">Add a project</Text>
            {businessName ? <Text className="text-muted text-xs mt-0.5">{businessName}</Text> : null}
          </View>
          <Pressable onPress={onClose} hitSlop={8}>
            <Text className="font-semibold text-base" style={{ color: BRONZE }}>Cancel</Text>
          </Pressable>
        </View>

        <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding" keyboardVerticalOffset={0}>
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ padding: 20, gap: 16, flexGrow: 1 }}
            keyboardShouldPersistTaps="handled"
          >
            <Text className="text-muted text-sm leading-5">
              Can&rsquo;t find your job in the list? Add it here. The office is told and can tidy up the details later.
            </Text>

            <View>
              <Label>Project name</Label>
              <TextInput
                value={name}
                onChangeText={setName}
                placeholder="e.g. 12 Smith St Richmond"
                placeholderTextColor={MUTED}
                autoCapitalize="words"
                autoCorrect={false}
                returnKeyType="next"
                style={inputStyle}
                editable={!saving}
              />
            </View>

            <View>
              <Label>Site address (optional)</Label>
              <TextInput
                value={address}
                onChangeText={setAddress}
                placeholder="Street, suburb"
                placeholderTextColor={MUTED}
                autoCapitalize="words"
                autoCorrect={false}
                returnKeyType="next"
                style={inputStyle}
                editable={!saving}
              />
            </View>

            <View>
              <Label>Client / builder (optional)</Label>
              <TextInput
                value={client}
                onChangeText={setClient}
                placeholder="Who the job is for"
                placeholderTextColor={MUTED}
                autoCapitalize="words"
                returnKeyType="done"
                style={inputStyle}
                editable={!saving}
              />
            </View>

            {matches.length > 0 ? (
              <View style={{ backgroundColor: AMBER_BG, borderColor: AMBER_LINE, borderWidth: 1, borderRadius: 14, padding: 14, gap: 10 }}>
                <Text style={{ color: AMBER_INK, fontWeight: '700' }}>
                  {matches.length === 1 ? 'A similar project already exists' : `${matches.length} similar projects already exist`}
                </Text>
                <Text style={{ color: AMBER_INK, fontSize: 13, lineHeight: 18 }}>
                  Check these before adding a new one. Tap &ldquo;Use this&rdquo; if it&rsquo;s the same job.
                </Text>
                {matches.map(({ project, reason }) => {
                  const archived = project.status === 'archived';
                  return (
                    <View
                      key={project.id}
                      style={{ backgroundColor: '#fff', borderRadius: 12, padding: 12, borderWidth: 1, borderColor: LINE, flexDirection: 'row', alignItems: 'center', gap: 10 }}
                    >
                      <View style={{ flex: 1 }}>
                        <Text style={{ fontWeight: '600', color: INK }}>{project.name}</Text>
                        {project.address ? <Text style={{ color: MUTED, fontSize: 13, marginTop: 2 }}>{project.address}</Text> : null}
                        {project.client ? <Text style={{ color: MUTED, fontSize: 13, marginTop: 2 }}>{project.client}</Text> : null}
                        <Text style={{ color: AMBER_INK, fontSize: 12, marginTop: 4 }}>
                          {describeReason(reason)}{archived ? ' · archived — ask the office to restore it' : ''}
                        </Text>
                      </View>
                      {!archived ? (
                        <Pressable
                          onPress={() => { onUseExisting(project); onClose(); }}
                          disabled={saving}
                          style={{ backgroundColor: BRONZE, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 }}
                        >
                          <Text style={{ color: '#fff', fontWeight: '600', fontSize: 13 }}>Use this</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            ) : null}

            {checking ? (
              <View className="flex-row items-center gap-2">
                <ActivityIndicator size="small" color={BRONZE} />
                <Text className="text-muted text-xs">Checking the full project list…</Text>
              </View>
            ) : null}
            {poolState === 'failed' ? (
              <Text className="text-muted text-xs">
                Could not load the full project list (no signal?). Checked against the projects already on this phone.
              </Text>
            ) : null}

            {error ? <Text className="text-red-600 text-sm">{error}</Text> : null}
          </ScrollView>

          <View className="p-5 bg-white" style={{ borderTopWidth: 1, borderTopColor: LINE }}>
            <Button
              label={saving ? 'Adding…' : checking ? 'Checking the project list…' : matches.length > 0 ? (reviewed ? 'Add as a new project anyway' : 'I’ve checked these — add a new project') : 'Add project'}
              loading={saving}
              disabled={saving || checking || name.trim().length < 2}
              variant={matches.length > 0 ? 'secondary' : 'primary'}
              onPress={add}
            />
            {Platform.OS === 'ios' ? <View style={{ height: 4 }} /> : null}
          </View>
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}
