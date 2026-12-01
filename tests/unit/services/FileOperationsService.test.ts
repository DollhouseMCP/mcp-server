import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import * as path from 'path';

// Create mock functions first
const mockLink = jest.fn<() => Promise<void>>();
const mockUnlink = jest.fn<() => Promise<void>>();
const mockMkdir = jest.fn<() => Promise<void>>();
const mockAccess = jest.fn<() => Promise<void>>();
const mockReaddir = jest.fn<() => Promise<string[]>>();
const mockRename = jest.fn<() => Promise<void>>();
const mockStat = jest.fn<() => Promise<any>>();
const mockOpen = jest.fn<() => Promise<any>>();

// Mock fs module BEFORE importing the service
jest.unstable_mockModule('fs', () => ({
  promises: {
    link: mockLink,
    unlink: mockUnlink,
    mkdir: mockMkdir,
    access: mockAccess,
    readdir: mockReaddir,
    rename: mockRename,
    stat: mockStat,
    open: mockOpen
  },
  constants: {
    O_CREAT: 64,
    O_EXCL: 128,
    O_WRONLY: 1
  }
}));

// Mock FileLockManager
const mockAtomicReadFile = jest.fn<() => Promise<string>>();
const mockAtomicWriteFile = jest.fn<() => Promise<void>>();

jest.unstable_mockModule('../../../src/security/fileLockManager.js', () => ({
  FileLockManager: jest.fn().mockImplementation(() => ({
    atomicReadFile: mockAtomicReadFile,
    atomicWriteFile: mockAtomicWriteFile
  }))
}));

// Mock SecurityMonitor
const mockLogSecurityEvent = jest.fn();
jest.unstable_mockModule('../../../src/security/securityMonitor.js', () => ({
  SecurityMonitor: {
    logSecurityEvent: mockLogSecurityEvent
  }
}));

// Mock logger
jest.unstable_mockModule('../../../src/utils/logger.js', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn()
  }
}));

// Now import the service after mocks are set up
const { FileOperationsService, isAbsentPathError, isAbsentKindError } = await import('../../../src/services/FileOperationsService.js');

describe('absence predicates', () => {
  it.each([['ENOENT', true, true], ['ENOTDIR', false, true], ['EACCES', false, false], [undefined, false, false]])(
    'classifies %s: proven absent %s, kind probe may answer no %s', (code, absent, kind) => {
      const error = Object.assign(new Error('probe'), code === undefined ? {} : { code });
      expect(isAbsentPathError(error)).toBe(absent);
      expect(isAbsentKindError(error)).toBe(kind);
    });
});
const { FileLockManager } = await import('../../../src/security/fileLockManager.js');
const { ElementType } = await import('../../../src/portfolio/types.js');

describe('FileOperationsService', () => {
  let service: InstanceType<typeof FileOperationsService>;

  beforeEach(() => {
    jest.clearAllMocks();
    mockLink.mockResolvedValue(undefined);
    // Create a new service instance with a new FileLockManager mock
    service = new FileOperationsService(new FileLockManager() as any);
  });

  describe('readFile', () => {
    it('should read file using atomic lock manager', async () => {
      const filePath = path.resolve('test', 'file.txt');
      const content = 'test content';
      mockAtomicReadFile.mockResolvedValue(content);

      const result = await service.readFile(filePath);

      expect(mockAtomicReadFile).toHaveBeenCalledWith(filePath, { encoding: 'utf-8' });
      expect(result).toBe(content);
    });

    it('should pass encoding options', async () => {
      const filePath = path.resolve('test', 'file.txt');
      mockAtomicReadFile.mockResolvedValue('');

      await service.readFile(filePath, { encoding: 'base64' });

      expect(mockAtomicReadFile).toHaveBeenCalledWith(filePath, { encoding: 'base64' });
    });

    it('should throw error if file exceeds max size', async () => {
      const filePath = path.resolve('test', 'large_file.txt');
      const largeContent = 'a'.repeat(10 * 1024 * 1024 + 1); // 10MB + 1 byte
      mockAtomicReadFile.mockResolvedValue(largeContent);

      await expect(service.readFile(filePath)).rejects.toThrow('File exceeds maximum size');
    });
  });

  describe('readElementFile', () => {
    it('should delegate to readFile', async () => {
      const filePath = path.resolve('test', 'element.md');
      const content = 'element content';
      mockAtomicReadFile.mockResolvedValue(content);

      const result = await service.readElementFile(filePath, ElementType.PERSONA);

      expect(mockAtomicReadFile).toHaveBeenCalledWith(filePath, { encoding: 'utf-8' });
      expect(result).toBe(content);
    });
  });

  describe('writeFile', () => {
    it('should write file using atomic lock manager', async () => {
      const filePath = path.resolve('test', 'file.txt');
      const content = 'new content';
      mockAtomicWriteFile.mockResolvedValue(undefined);

      await service.writeFile(filePath, content);

      expect(mockAtomicWriteFile).toHaveBeenCalledWith(filePath, content, { encoding: 'utf-8' });
    });

    it('should use active session PathValidator validated path for writes', async () => {
      const filePath = path.resolve('users', 'alice', 'file.txt');
      const validatedPath = path.resolve('real', 'users', 'alice', 'file.txt');
      const content = 'new content';
      const enforceWritablePath = jest.fn<(filePath: string) => Promise<string>>()
        .mockResolvedValue(validatedPath);
      service.setSessionContainerRegistryProvider(() => ({
        getActiveContainer: () => ({
          resolve: () => ({ enforceWritablePath }),
        }),
      } as any));
      mockAtomicWriteFile.mockResolvedValue(undefined);

      await service.writeFile(filePath, content);

      expect(enforceWritablePath).toHaveBeenCalledWith(filePath);
      expect(mockAtomicWriteFile).toHaveBeenCalledWith(validatedPath, content, { encoding: 'utf-8' });
    });

    it('should log and rethrow active session write sandbox violations', async () => {
      const filePath = path.resolve('users', 'bob', 'file.txt');
      const error = new Error('Write access denied');
      service.setSessionContainerRegistryProvider(() => ({
        getActiveContainer: () => ({
          resolve: () => ({
            enforceWritablePath: jest.fn<() => Promise<string>>().mockRejectedValue(error),
          }),
        }),
      } as any));

      await expect(service.writeFile(filePath, 'content')).rejects.toThrow('Write access denied');
      expect(mockLogSecurityEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'WRITE_SANDBOX_VIOLATION',
          severity: 'HIGH',
          additionalData: { operation: 'writeFile' },
        })
      );
      expect(mockAtomicWriteFile).not.toHaveBeenCalled();
    });

    it('should throw error if content exceeds max size', async () => {
      const filePath = path.resolve('test', 'large_file.txt');
      const largeContent = 'a'.repeat(10 * 1024 * 1024 + 1);

      await expect(service.writeFile(filePath, largeContent)).rejects.toThrow('Content exceeds maximum size');
      expect(mockAtomicWriteFile).not.toHaveBeenCalled();
    });
  });

  describe('deleteFile', () => {
    it('should delete file using fs.unlink', async () => {
      const filePath = path.resolve('test', 'file.txt');
      mockUnlink.mockResolvedValue(undefined);

      await service.deleteFile(filePath);

      expect(mockUnlink).toHaveBeenCalledWith(filePath);
    });

    it('should log security event when elementType is provided', async () => {
      const filePath = path.resolve('test', 'element.md');
      mockUnlink.mockResolvedValue(undefined);

      await service.deleteFile(filePath, ElementType.PERSONA);

      expect(mockLogSecurityEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'FILE_DELETED',
          severity: 'MEDIUM',
          details: expect.stringContaining('Deleted')
        })
      );
    });

    it('should ignore ENOENT errors', async () => {
      const filePath = path.resolve('test', 'missing.txt');
      const error: any = new Error('File not found');
      error.code = 'ENOENT';
      mockUnlink.mockRejectedValue(error);

      await expect(service.deleteFile(filePath)).resolves.not.toThrow();
    });

    it('should throw other errors', async () => {
      const filePath = path.resolve('test', 'locked.txt');
      const error: any = new Error('Permission denied');
      error.code = 'EACCES';
      mockUnlink.mockRejectedValue(error);

      await expect(service.deleteFile(filePath)).rejects.toThrow('Permission denied');
    });
  });

  describe('createDirectory', () => {
    it('should create directory recursively', async () => {
      const dirPath = path.resolve('test', 'dir');
      mockMkdir.mockResolvedValue(undefined);

      await service.createDirectory(dirPath);

      expect(mockMkdir).toHaveBeenCalledWith(dirPath, { recursive: true });
    });
  });

  describe('resolvePath', () => {
    it('should resolve valid paths', () => {
      const base = path.resolve('base');
      const relative = 'file.txt';

      const result = service.resolvePath(relative, base);
      expect(result).toBe(path.resolve(base, relative));
    });

    it('should throw on traversal attempts', () => {
      const base = path.resolve('base');
      const relative = '../outside.txt';

      expect(() => service.resolvePath(relative, base)).toThrow();
    });
  });

  describe('validatePath', () => {
    it('should return true for valid paths', () => {
      expect(service.validatePath('file.txt', path.resolve('base'))).toBe(true);
    });

    it('should return false for invalid paths', () => {
      expect(service.validatePath('../outside.txt', path.resolve('base'))).toBe(false);
    });
  });

  describe('exists', () => {
    it.each(['ENOTDIR', 'EACCES', 'EIO'])('classifies access error %s', async code => {
      const error = Object.assign(new Error(code), { code });
      mockAccess.mockRejectedValue(error);
      if (code === 'ENOTDIR') await expect(service.exists(path.resolve('test', 'file.txt'))).resolves.toBe(false);
      else await expect(service.exists(path.resolve('test', 'file.txt'))).rejects.toMatchObject({ cause: error });
    });
    it('should return true if file exists', async () => {
      mockAccess.mockResolvedValue(undefined);
      const result = await service.exists(path.resolve('test', 'file.txt'));
      expect(result).toBe(true);
      expect(mockAccess).toHaveBeenCalledWith(path.resolve('test', 'file.txt'));
    });

    it('should return false if file does not exist', async () => {
      mockAccess.mockRejectedValue(Object.assign(new Error('gone'), { code: 'ENOENT' }));
      const result = await service.exists(path.resolve('test', 'file.txt'));
      expect(result).toBe(false);
    });
  });

  describe('listDirectory', () => {
    it('should list files in directory', async () => {
      const files = ['file1.txt', 'file2.txt'];
      mockReaddir.mockResolvedValue(files);

      const result = await service.listDirectory(path.resolve('test', 'dir'));
      expect(result).toEqual(files);
      expect(mockReaddir).toHaveBeenCalledWith(path.resolve('test', 'dir'));
    });

    it('should throw error if listing fails', async () => {
      mockReaddir.mockRejectedValue(new Error('Access denied'));
      await expect(service.listDirectory(path.resolve('test', 'dir'))).rejects.toThrow('Access denied');
    });
  });

  describe('renameFile', () => {
    it('should rename file', async () => {
      mockRename.mockResolvedValue(undefined);

      await service.renameFile(path.resolve('old', 'path'), path.resolve('new', 'path'));
      expect(mockRename).toHaveBeenCalledWith(path.resolve('old', 'path'), path.resolve('new', 'path'));
    });

    it('should throw error if rename fails', async () => {
      mockRename.mockRejectedValue(new Error('Failed'));
      await expect(service.renameFile(path.resolve('old', 'path'), path.resolve('new', 'path'))).rejects.toThrow('Failed');
    });
  });

  describe('stat', () => {
    it('should return file stats', async () => {
      const mockStats = { size: 1024, isFile: () => true, isDirectory: () => false };
      mockStat.mockResolvedValue(mockStats);

      const result = await service.stat(path.resolve('test', 'file.txt'));
      expect(result).toBe(mockStats);
      expect(mockStat).toHaveBeenCalledWith(path.resolve('test', 'file.txt'));
    });

    it('should throw error if stat fails', async () => {
      mockStat.mockRejectedValue(new Error('File not found'));
      await expect(service.stat(path.resolve('test', 'missing.txt'))).rejects.toThrow('File not found');
    });
  });

  describe('createFileExclusive', () => {
    it('should create file exclusively when it does not exist', async () => {
      const filePath = path.resolve('test', 'new-file.txt');
      const content = 'new content';
      const mockFileHandle = {
        stat: jest.fn<() => Promise<{dev: number; ino: number}>>().mockResolvedValue({dev: 1, ino: 2}),
        writeFile: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
        close: jest.fn<() => Promise<void>>().mockResolvedValue(undefined)
      };
      mockOpen.mockResolvedValue(mockFileHandle);

      const result = await service.createFileExclusive(filePath, content);

      expect(result).toBe(true);
      const staged = mockOpen.mock.calls[0][0];
      expect(path.dirname(staged)).toBe(path.dirname(filePath));
      expect(path.basename(staged)).toMatch(/^\.new-file\.txt\..+\.tmp$/u);
      expect(mockLink).toHaveBeenCalledWith(staged, filePath);
      expect(mockUnlink).toHaveBeenCalledWith(staged);
      expect(mockFileHandle.writeFile).toHaveBeenCalledWith(content, { encoding: 'utf-8' });
      expect(mockFileHandle.close).toHaveBeenCalled();
    });

    it('should return false if file already exists', async () => {
      const filePath = path.resolve('test', 'existing-file.txt');
      const content = 'content';
      const error: any = new Error('File exists');
      error.code = 'EEXIST';
      mockOpen.mockResolvedValue({
        writeFile: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
        close: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
      });
      mockLink.mockRejectedValue(error);

      const result = await service.createFileExclusive(filePath, content);

      expect(result).toBe(false);
    });

    it('should throw error if content exceeds max size', async () => {
      const filePath = path.resolve('test', 'large-file.txt');
      const largeContent = 'a'.repeat(10 * 1024 * 1024 + 1);

      await expect(service.createFileExclusive(filePath, largeContent)).rejects.toThrow('Content exceeds maximum size');
      expect(mockOpen).not.toHaveBeenCalled();
    });

    it('should throw other errors', async () => {
      const filePath = path.resolve('test', 'file.txt');
      const content = 'content';
      const error: any = new Error('Permission denied');
      error.code = 'EACCES';
      mockOpen.mockRejectedValue(error);

      await expect(service.createFileExclusive(filePath, content)).rejects.toThrow('Permission denied');
    });
  });
  it.each(['ENOENT', 'ENOTDIR', 'EACCES', 'EIO'])('classifies directory probe %s', async code => {
    const error = Object.assign(new Error(code), { code });
    const stat = jest.spyOn(service, 'stat').mockRejectedValue(error);
    try {
      // Only a missing path is absence; ENOTDIR and every other failure reject, client-safe, with the cause retained.
      if (code === 'ENOENT') await expect(service.directoryExists(path.resolve('test'))).resolves.toBe(false);
      else await expect(service.directoryExists(path.resolve('test'))).rejects.toMatchObject({ code, cause: error });
    } finally { stat.mockRestore(); }
  });

  it('answers true for a directory and refuses a file at the path as ENOTDIR, like the storage backend', async () => {
    const stat = jest.spyOn(service, 'stat').mockResolvedValue({ isDirectory: () => true } as import('node:fs').Stats);
    try {
      await expect(service.directoryExists(path.resolve('test'))).resolves.toBe(true);
      stat.mockResolvedValue({ isDirectory: () => false } as import('node:fs').Stats);
      await expect(service.directoryExists(path.resolve('test'))).rejects.toMatchObject({ code: 'ENOTDIR' });
    } finally { stat.mockRestore(); }
  });

});
