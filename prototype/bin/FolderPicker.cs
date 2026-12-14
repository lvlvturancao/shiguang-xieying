using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;

// 现代 Windows 文件夹选择器（IFileDialog，资源管理器样式，地址栏可输入路径）。
// 用法: FolderPicker.exe <输出文件> [描述] [默认打开路径]
class FolderPicker
{
    const uint FOS_PICKFOLDERS = 0x20;
    const uint FOS_FORCEFILESYSTEM = 0x40;
    const uint FOS_PATHMUSTEXIST = 0x800;
    const int SIGDN_FILESYSPATH = unchecked((int)0x80058000);

    [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7"), ClassInterface(ClassInterfaceType.None)]
    class FileOpenDialogRCW { }

    [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IFileOpenDialog
    {
        [PreserveSig] int Show(IntPtr hwndOwner);
        [PreserveSig] int SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
        [PreserveSig] int SetFileTypeIndex(uint iFileType);
        [PreserveSig] int GetFileTypeIndex(out uint piFileType);
        [PreserveSig] int Advise(IntPtr pfde, out uint pdwCookie);
        [PreserveSig] int Unadvise(uint dwCookie);
        [PreserveSig] int SetOptions(uint fos);
        [PreserveSig] int GetOptions(out uint pfos);
        [PreserveSig] int SetDefaultFolder(IShellItem psi);
        [PreserveSig] int SetFolder(IShellItem psi);
        [PreserveSig] int GetFolder(out IShellItem ppsi);
        [PreserveSig] int GetCurrentSelection(out IShellItem ppsi);
        [PreserveSig] int SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        [PreserveSig] int GetFileName(out IntPtr ppszName);
        [PreserveSig] int SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        [PreserveSig] int SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        [PreserveSig] int SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        [PreserveSig] int GetResult(out IShellItem ppsi);
        [PreserveSig] int AddPlace(IShellItem psi, int fdap);
        [PreserveSig] int SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszExt);
        [PreserveSig] int Close(int hr);
        [PreserveSig] int SetClientGuid(ref Guid guid);
        [PreserveSig] int ClearClientData();
        [PreserveSig] int SetFilter(IntPtr pFilter);
        [PreserveSig] int GetResults(out IntPtr ppitems);
        [PreserveSig] int GetSelectedItems(out IntPtr ppsai);
    }

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IShellItem
    {
        [PreserveSig] int BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        [PreserveSig] int GetParent(out IShellItem ppsi);
        [PreserveSig] int GetDisplayName(int sigdnName, out IntPtr ppszName);
        [PreserveSig] int GetAttributes(int sfgaoMask, out int psfgaoAttribs);
        [PreserveSig] int Compare(IShellItem psi, int hint, out int piOrder);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    static extern void SHCreateItemFromParsingName(
        [MarshalAs(UnmanagedType.LPWStr)] string pszPath, IntPtr pbc,
        ref Guid riid, [MarshalAs(UnmanagedType.Interface)] out IShellItem ppv);

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    [DllImport("ole32.dll")]
    static extern void CoTaskMemFree(IntPtr hMem);

    static string ItemPath(IShellItem item)
    {
        IntPtr psz;
        if (item.GetDisplayName(SIGDN_FILESYSPATH, out psz) == 0 && psz != IntPtr.Zero)
        {
            string s = Marshal.PtrToStringUni(psz);
            CoTaskMemFree(psz);
            return s;
        }
        return null;
    }

    [STAThread]
    static int Main(string[] args)
    {
        string outFile = args.Length > 0 ? args[0] : null;
        string desc = args.Length > 1 ? args[1] : "选择文件夹";
        string initialPath = args.Length > 2 ? args[2] : null;
        try
        {
            IFileOpenDialog dlg = (IFileOpenDialog)(new FileOpenDialogRCW());
            dlg.SetOptions(FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
            if (!string.IsNullOrEmpty(desc)) dlg.SetTitle(desc);
            if (!string.IsNullOrEmpty(initialPath) && Directory.Exists(initialPath))
            {
                Guid iid = typeof(IShellItem).GUID;
                IShellItem folder;
                SHCreateItemFromParsingName(initialPath, IntPtr.Zero, ref iid, out folder);
                dlg.SetDefaultFolder(folder);
            }
            // 把当前前台窗口作为 owner，确保对话框显示在最前面、不被浏览器挡住。
            IntPtr owner = GetForegroundWindow();
            int hr = dlg.Show(owner);
            if (hr == 0)
            {
                IShellItem result;
                if (dlg.GetResult(out result) == 0)
                {
                    string path = ItemPath(result);
                    if (!string.IsNullOrEmpty(path) && outFile != null)
                        File.WriteAllText(outFile, path, new UTF8Encoding(false));
                    return 0;
                }
            }
            return 1; // 取消
        }
        catch
        {
            return 2;
        }
    }
}
