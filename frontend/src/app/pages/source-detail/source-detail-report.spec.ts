
import { Subject } from 'rxjs';
import { SourceDetailComponent } from './source-detail.component';

describe('SourceDetailComponent report download', () => {
  let requests: Subject<Blob>;
  let api: any;
  let component: SourceDetailComponent;

  beforeEach(() => {
    requests = new Subject<Blob>();
    api = { exportSourceReport: jasmine.createSpy('exportSourceReport').and.returnValue(requests) };
    component = new SourceDetailComponent(api, { getCurrentNavigation: () => null } as any, {} as any);
    component.selectedSource = { id: 'source-7', display: 'Synthetic Clinic' } as any;
  });

  it('downloads the report for the selected source once', () => {
    const click = spyOn(HTMLAnchorElement.prototype, 'click');
    component.downloadReport();
    component.downloadReport();
    expect(api.exportSourceReport).toHaveBeenCalledOnceWith('source-7');
    expect(component.reportDownloading).toBeTrue();
    requests.next(new Blob(['<html></html>'], { type: 'text/html' }));
    expect(click).toHaveBeenCalled();
    expect((click.calls.mostRecent().object as HTMLAnchorElement).download).toBe('yourphr-synthetic-clinic-report.html');
    expect(component.reportDownloading).toBeFalse();
  });

  it('shows an error and allows retry when the download fails', () => {
    component.downloadReport();
    requests.error(new Error('failed'));
    expect(component.reportDownloading).toBeFalse();
    expect(component.reportError).toContain('could not be downloaded');
  });
});
