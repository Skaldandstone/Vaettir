"use client";
import { useState } from "react";
import { trpcReact } from "@/lib/trpcReact";
import { ActionButton } from "./ui/ActionButton";

export function IdentityDirectorySetup({organizationId,onPrepared}:{organizationId:string;onPrepared:()=>Promise<unknown>}){
  const utils=trpcReact.useUtils();
  const organizations=trpcReact.identityAccess.providerOrganizations.useQuery({organizationId},{retry:false});
  const bind=trpcReact.identityAccess.bindProvider.useMutation();
  const prepare=trpcReact.identityAccess.prepareDirectory.useMutation();
  const [selected,setSelected]=useState("");
  const [candidates,setCandidates]=useState<{id:string;name:string;enabled:boolean;paused:boolean}[]>([]);
  const [directory,setDirectory]=useState("");
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  async function discover(){
    setBusy(true);setError("");setCandidates([]);setDirectory("");
    try{await bind.mutateAsync({organizationId,clerkOrganizationId:selected,confirmed:true});setCandidates(await utils.identityAccess.directoryCandidates.fetch({organizationId}));}
    catch{setError("Connection unavailable. Review provider setup and retry.");}finally{setBusy(false);}
  }
  async function connect(){
    setBusy(true);setError("");
    try{await prepare.mutateAsync({organizationId,directoryId:directory,confirmed:true});await onPrepared();setCandidates([]);setDirectory("");}
    catch{setError("Setup could not be confirmed. Reload before retrying.");}finally{setBusy(false);}
  }
  return <section aria-label="Connect directory">
    <h3>Connect directory</h3>
    <label>Provider organization<select value={selected} disabled={busy} onChange={event=>{setSelected(event.target.value);setCandidates([]);setDirectory("");}}><option value="">Choose organization</option>{organizations.data?.map(org=><option key={org.id} value={org.id}>{org.name}</option>)}</select></label>
    <ActionButton type="button" className="btn-secondary" disabled={busy||!selected} onClick={()=>void discover()} tooltip="Read directories from the organization you administer">Find directories</ActionButton>
    {organizations.isError&&<p role="alert">Provider access unavailable.</p>}
    {organizations.data?.length===0&&<p>Set up your provider organization first. <a href="/guide#directory">Setup guide</a></p>}
    {!!candidates.length&&<><label>Directory<select value={directory} disabled={busy} onChange={event=>setDirectory(event.target.value)}><option value="">Choose directory</option>{candidates.map(item=><option key={item.id} value={item.id} disabled={!item.enabled||item.paused}>{item.name}{!item.enabled||item.paused?" · Not syncing":""}</option>)}</select></label>
      <ActionButton type="button" className="btn-secondary" disabled={busy||!directory} onClick={()=>void connect()} tooltip="Prepare this directory; access remains off until you review and enable its mappings">Connect</ActionButton></>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
