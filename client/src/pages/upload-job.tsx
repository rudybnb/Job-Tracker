import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import UploadCsv from "@/components/upload-csv";
import { JobEvidenceSelector } from "@/components/job-evidence-panel";
import DrawingUploadReview from "@/components/drawing-upload-review";
import { FileText, Clock, CheckCircle, XCircle, AlertCircle, Trash2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { formatUploadDate } from "@shared/job-upload-import";
import "./hallmark-sweep.css";

interface CsvUpload {
  id: string;
  filename: string;
  status: "processing" | "processed" | "failed";
  jobsCount: string;
  uploadedAt?: string | null;
  createdAt?: string | null;
}

function getStatusIcon(status: string) {
  switch (status) {
    case "processed":
      return <CheckCircle className="h-5 w-5 text-green-600" />;
    case "failed":
      return <XCircle className="h-5 w-5 text-red-600" />;
    case "processing":
      return <Clock className="h-5 w-5 text-yellow-600" />;
    default:
      return <AlertCircle className="h-5 w-5 text-gray-600" />;
  }
}

function getStatusText(status: string) {
  switch (status) {
    case "processed":
      return "Completed";
    case "failed":
      return "Failed";
    case "processing":
      return "Processing";
    default:
      return "Unknown";
  }
}

function getStatusColor(status: string) {
  switch (status) {
    case "processed":
      return "text-green-700 bg-green-100";
    case "failed":
      return "text-red-700 bg-red-100";
    case "processing":
      return "text-yellow-700 bg-yellow-100";
    default:
      return "text-gray-700 bg-gray-100";
  }
}

// Local login flags can outlive the server session after a deploy.
export default function UploadJob() {
  const [access,setAccess]=useState<"checking"|"ready"|"login"|"error">("checking");
  useEffect(()=>{
    let current:AbortController|undefined;
    const check=async()=>{
      current?.abort();
      const controller=current=new AbortController();
      try{
        const response=await fetch("/api/simple-session",{cache:"no-store",credentials:"same-origin",signal:controller.signal});
        if(!response.ok)throw Error();
        const data=await response.json();
        if(controller.signal.aborted)return;
        const valid=data.authenticated===true && data.user?.id && ["admin","administrator","superadmin"].includes(String(data.user.role).toLowerCase());
        setAccess(valid?"ready":"login");
      }catch{if(!controller.signal.aborted)setAccess("error");}
    };
    const expired=()=>{current?.abort();setAccess("login");};
    void check();
    window.addEventListener("focus",check);
    window.addEventListener("upload-session-expired",expired);
    return ()=>{current?.abort();window.removeEventListener("focus",check);window.removeEventListener("upload-session-expired",expired);};
  },[]);
  if(access==="ready")return <AuthenticatedUploads/>;
  return <main className="min-h-screen bg-slate-950 px-6 py-16 text-slate-100">
    <section className="mx-auto max-w-lg space-y-5 rounded-xl border border-slate-700 bg-slate-900 p-6">
      <h1 className="text-xl font-semibold">Drawing uploads</h1>
      {access==="checking"?<p role="status">Checking your office session…</p>:
       access==="login"?<><p>Sign in as an administrator to open your drawings. JobTracker will bring you back here.</p>
       <a className="inline-block rounded bg-amber-400 px-4 py-2 font-medium text-slate-950" href="/login?returnTo=upload">Sign in to JobTracker</a></>:
       <><p>Could not verify the office session. Check your connection.</p><button onClick={()=>location.reload()}>Try again</button></>}
    </section>
  </main>;
}

function AuthenticatedUploads() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  
  const { data: uploads = [] } = useQuery<CsvUpload[]>({
    queryKey: ['/api/csv-uploads'],
  });

  const deleteMutation = useMutation({
    mutationFn: async (uploadId: string) => {
      const response = await apiRequest('DELETE', `/api/csv-uploads/${uploadId}`);
      if (!response.ok) {
        throw new Error('Failed to delete upload record');
      }
      return response.json();
    },
    onSuccess: () => {
      toast({
        title: "Upload Record Removed",
        description: "Upload record was removed from Recent Uploads. Live jobs remain intact.",
      });
      queryClient.invalidateQueries({ queryKey: ['/api/csv-uploads'] });
    },
    onError: (error) => {
      const errorMessage = error instanceof Error ? error.message : "Failed to delete upload";
      if (errorMessage.includes("401") || errorMessage.toLowerCase().includes("unauthorized")) {
        toast({
          title: "Session Expired",
          description: "Admin session has expired. Please log in again to manage uploads.",
          variant: "destructive",
        });
        setTimeout(() => {
          window.location.href = "/login";
        }, 1500);
        return;
      }
      toast({
        title: "Delete Failed",
        description: errorMessage,
        variant: "destructive",
      });
    },
  });

  const handleDeleteUpload = (uploadId: string, filename: string) => {
    if (confirm(`Remove "${filename}" from Recent Uploads?\n\nNote: This removes the upload history entry only. Live jobs and schedules created in the system will remain intact.`)) {
      deleteMutation.mutate(uploadId);
    }
  };

  return (
    <div className="hallmark-sweep min-h-screen bg-slate-900">
      {/* Header */}
      <div className="bg-slate-800 border-b border-slate-700 sticky top-0 z-50">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
          <div className="flex justify-between h-16">
            <div className="flex items-center">
              <div className="flex items-center gap-3">
                <span className="hallmark-logo-mark">
                  <img src="/sculpt-projects-logo.png" alt="Sculpt Projects" />
                </span>
                <h1 className="text-2xl font-bold text-amber-400">Upload Job Files</h1>
              </div>
            </div>
            <div className="flex items-center space-x-4">
              <button 
                onClick={() => window.location.href = '/'}
                className="text-slate-300 hover:text-amber-400"
              >
                ← Back to Dashboard
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <DrawingUploadReview />
        <JobEvidenceSelector />

        <div className="mt-8 grid grid-cols-1 lg:grid-cols-2 gap-8">
          {/* Upload Section */}
          <div>
            <div className="mb-3">
              <h2 className="text-lg font-semibold text-slate-200">Legacy Estimate Imports</h2>
              <p className="text-sm text-slate-400">CSV, XLSX and HBXL Word quote uploads remain available for existing workflows.</p>
            </div>
            <UploadCsv />
          </div>

          {/* Upload History */}
          <div className="bg-slate-800 rounded-lg border border-slate-700 p-6">
            <h3 className="text-lg font-semibold text-amber-400 mb-4">Recent Uploads</h3>
            
            {uploads.length === 0 ? (
              <div className="text-center py-8">
                <FileText className="mx-auto h-12 w-12 text-slate-500 mb-4" />
                <p className="text-slate-400">No uploads yet</p>
                <p className="text-sm text-slate-500 mt-1">
                  Upload your first CSV file to get started
                </p>
              </div>
            ) : (
              <div className="space-y-4 max-h-96 overflow-y-auto">
                {uploads.slice().reverse().map((upload) => (
                  <div
                    key={upload.id}
                    className="flex items-center justify-between p-4 border border-slate-600 rounded-lg hover:bg-slate-700/50"
                  >
                    <div className="flex items-center space-x-3">
                      <FileText className="h-8 w-8 text-slate-400" />
                      <div>
                        <div className="font-medium text-slate-200">
                          {upload.filename}
                        </div>
                        <div className="text-sm text-slate-400">
                          {upload.jobsCount} job(s) created
                        </div>
                        <div className="text-xs text-slate-500">
                          {formatUploadDate(upload.uploadedAt || upload.createdAt)}
                        </div>
                      </div>
                    </div>
                    
                    <div className="flex items-center space-x-3">
                      <div className="flex items-center space-x-2">
                        {getStatusIcon(upload.status)}
                        <span
                          className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${getStatusColor(
                            upload.status
                          )}`}
                        >
                          {getStatusText(upload.status)}
                        </span>
                      </div>
                      <Button
                        onClick={() => handleDeleteUpload(upload.id, upload.filename)}
                        disabled={deleteMutation.isPending}
                        variant="ghost"
                        size="sm"
                        className="text-red-400 hover:text-red-300 hover:bg-red-900/20 p-1 h-8 w-8"
                        title="Remove from Recent Uploads (keeps live jobs intact)"
                        aria-label="Remove upload record from Recent Uploads"
                      >
                        {deleteMutation.isPending ? (
                          <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-red-400"></div>
                        ) : (
                          <Trash2 className="h-4 w-4" />
                        )}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Navigation */}
      <div className="fixed bottom-0 left-0 right-0 bg-slate-800 border-t border-slate-700">
        <div className="grid grid-cols-4 text-center">
          <button 
            onClick={() => window.location.href = '/'}
            className="py-3 px-4 text-slate-400 hover:text-white"
          >
            <i className="fas fa-home block mb-1"></i>
            <span className="text-xs">Dashboard</span>
          </button>
          <button 
            onClick={() => window.location.href = '/job-assignments'}
            className="py-3 px-4 text-slate-400 hover:text-white"
          >
            <i className="fas fa-briefcase block mb-1"></i>
            <span className="text-xs">Jobs</span>
          </button>
          <button 
            onClick={() => window.location.href = '/admin'}
            className="py-3 px-4 text-slate-400 hover:text-white"
          >
            <i className="fas fa-user-cog block mb-1"></i>
            <span className="text-xs">Admin</span>
          </button>
          <button className="py-3 px-4 text-yellow-400">
            <i className="fas fa-upload block mb-1"></i>
            <span className="text-xs">Upload</span>
          </button>
        </div>
      </div>
      
      {/* Add bottom padding to account for fixed navigation */}
      <div className="h-20"></div>
    </div>
  );
}
